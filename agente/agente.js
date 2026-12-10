// ─────────────────────────────────────────────────────────────────────────────
// CorporTV — Agente local
//
// Roda no aparelho que fica atrás da TV (Raspberry Pi, mini PC). Faz o papel de
// espelho local do servidor:
//
//   1. Consulta a programação no servidor de tempos em tempos (JSON pequeno).
//   2. Baixa os vídeos para o disco local, DEVAGAR e com retomada.
//   3. Serve tudo em 127.0.0.1 — o navegador toca do disco, sem tocar na rede.
//
// Com isso a exibição não gera tráfego nenhum: o vídeo já está no aparelho.
// O download acontece uma vez, no ritmo configurado, e não se repete enquanto o
// arquivo não mudar no servidor.
//
// O player NÃO precisa de nenhuma alteração: ele continua pedindo
// /api/player/<tela> e /uploads/<arquivo>, só que para o agente, que responde
// com os caminhos locais.
//
// Uso:  node agente.js
// Config: variáveis de ambiente ou o bloco CONFIG abaixo.
// ─────────────────────────────────────────────────────────────────────────────
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const os = require('os');
const { URL } = require('url');

const CONFIG = {
  // Sem padrão de propósito: um endereço chutado aqui vira tela preta silenciosa
  // no dia em que alguém esquecer de configurar. Melhor recusar a subir.
  servidor: process.env.CORPTV_SERVIDOR,
  chaveAparelho: process.env.CORPTV_DEVICE_TOKEN || '',
  // Tela inicial, opcional. Normalmente a tela é escolhida no painel (Telas →
  // Aparelhos); esta variável só vale para quem instalou antes disso ou sem painel.
  tela: process.env.CORPTV_TELA || '',
  porta: parseInt(process.env.CORPTV_PORTA || '8080', 10),
  pasta: process.env.CORPTV_CACHE || path.join(__dirname, 'cache'),
  // Ritmo do download. 2 Mb/s por aparelho: 4 aparelhos = 8 Mb/s, abaixo do
  // teto de 12 Mb/s do servidor. Um vídeo de 106 MB leva ~7 minutos.
  limiteMbps: parseFloat(process.env.CORPTV_LIMITE_MBPS || '2'),
  // De quanto em quanto tempo confere a programação.
  intervaloProgramacaoS: parseInt(process.env.CORPTV_INTERVALO || '60', 10),
  // De quanto em quanto tempo avisa o painel que está ligado e pergunta a tela.
  // Separado da programação: um download longo não pode fazer a Pi parecer
  // desligada, nem atrasar a troca de tela escolhida no painel.
  intervaloRegistroS: parseInt(process.env.CORPTV_INTERVALO_REGISTRO || '15', 10),
  // Espalha o início dos downloads para vários aparelhos não baixarem juntos.
  jitterMaxS: parseInt(process.env.CORPTV_JITTER || '90', 10),
  // De quanto em quanto tempo baixa de novo a página do player.
  intervaloPlayerS: parseInt(process.env.CORPTV_INTERVALO_PLAYER || '600', 10)
};

if (!CONFIG.servidor) {
  console.error('CORPTV_SERVIDOR nao foi configurado. Exemplo: http://192.168.0.10:3000');
  console.error('No Raspberry Pi, a linha fica em /etc/systemd/system/corptv-agente.service');
  process.exit(1);
}
if (CONFIG.chaveAparelho && (!/^https:\/\//i.test(CONFIG.servidor) ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(CONFIG.chaveAparelho))) {
  console.error('A credencial do aparelho exige CORPTV_SERVIDOR em HTTPS e um token válido.');
  process.exit(1);
}

const LIMITE_BYTES_S = Math.round((CONFIG.limiteMbps * 1e6) / 8);
const arqEstado = path.join(CONFIG.pasta, 'estado.json');
const arqPlaylist = path.join(CONFIG.pasta, 'playlist.json');

fs.mkdirSync(CONFIG.pasta, { recursive: true });

// ── IDENTIDADE DO APARELHO ───────────────────────────────────────────────────
// Id gerado uma vez e guardado no cache: é por ele que o painel reconhece este
// aparelho e escolhe a tela. A última tela escolhida fica junto, para a TV
// voltar a exibi-la mesmo se ligar sem rede.
const arqAparelho = path.join(CONFIG.pasta, 'aparelho.json');
const aparelho = (() => {
  let salvo = {};
  try { salvo = JSON.parse(fs.readFileSync(arqAparelho, 'utf8')); } catch (e) { /* primeira vez */ }
  return { id: salvo.id || crypto.randomUUID(), tela: typeof salvo.tela === 'string' ? salvo.tela : CONFIG.tela };
})();
let telaAtual = aparelho.tela;

function salvarAparelho() {
  try { fs.writeFileSync(arqAparelho, JSON.stringify({ id: aparelho.id, tela: telaAtual })); } catch (err) {
    log('ERRO', 'nao consegui salvar a identidade do aparelho', { msg: err.message });
  }
}
salvarAparelho();

function log(nivel, msg, extra) {
  const linha = `[${new Date().toISOString()}] ${nivel} ${msg}` + (extra ? ' ' + JSON.stringify(extra) : '');
  (nivel === 'ERRO' ? console.error : console.log)(linha);
}

// ── ESTADO EM DISCO ──────────────────────────────────────────────────────────
// Guarda, por arquivo, a "versão" que temos (ETag do servidor) e o tamanho.
// É assim que sabemos se precisa baixar de novo.
function lerEstado() {
  try { return JSON.parse(fs.readFileSync(arqEstado, 'utf8')); } catch (e) { return {}; }
}
function salvarEstado(e) {
  try { fs.writeFileSync(arqEstado, JSON.stringify(e, null, 2)); } catch (err) {
    log('ERRO', 'nao consegui salvar o estado', { msg: err.message });
  }
}

// ── HTTP ─────────────────────────────────────────────────────────────────────
// Último endereço em que o servidor respondeu. Medido num prédio da empresa: o DNS da
// rede de lá às vezes leva 5 s ou devolve "não encontrado" (o segundo servidor DNS é
// público e não conhece o nome interno). Com DNS falhando, a Pi usa o último endereço
// que funcionou; o nome continua indo no cabeçalho Host, então o nginx acerta o site.
const arqEnderecoServidor = path.join(CONFIG.pasta, 'servidor-endereco.json');
let enderecoConhecido = (() => {
  try { return JSON.parse(fs.readFileSync(arqEnderecoServidor, 'utf8')); } catch (e) { return null; }
})();
let avisouDns = false;
function procurarServidor(host, opcoes, cb) {
  if (typeof opcoes === 'function') { cb = opcoes; opcoes = {}; }
  dns.lookup(host, opcoes, (err, endereco, familia) => {
    if (!err) {
      const primeiro = Array.isArray(endereco) ? endereco[0] : { address: endereco, family: familia };
      avisouDns = false;
      if (primeiro && (!enderecoConhecido || enderecoConhecido.host !== host || enderecoConhecido.address !== primeiro.address)) {
        enderecoConhecido = { host, address: primeiro.address, family: primeiro.family };
        try { fs.writeFileSync(arqEnderecoServidor, JSON.stringify(enderecoConhecido)); } catch (e) { /* segue */ }
      }
      return cb(null, endereco, familia);
    }
    if (enderecoConhecido && enderecoConhecido.host === host) {
      if (!avisouDns) {
        log('AVISO', 'DNS falhou; usando o ultimo endereco conhecido do servidor', { host, endereco: enderecoConhecido.address, erro: err.code });
        avisouDns = true;
      }
      const { address, family } = enderecoConhecido;
      return opcoes && opcoes.all ? cb(null, [{ address, family }]) : cb(null, address, family);
    }
    cb(err);
  });
}

function pedir(url, opcoes) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const options = Object.assign({ timeout: 20000, lookup: procurarServidor }, opcoes || {});
    if (CONFIG.chaveAparelho && u.origin === new URL(CONFIG.servidor).origin) {
      options.headers = { ...options.headers, 'X-CorpTV-Device': aparelho.id,
        Authorization: 'Bearer ' + CONFIG.chaveAparelho };
    }
    const req = lib.request(u, options, resolve);
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('tempo esgotado')); });
    if (opcoes && opcoes.corpo) req.write(opcoes.corpo);
    req.end();
  });
}

function lerTudo(res) {
  return new Promise((resolve, reject) => {
    let d = '';
    res.setEncoding('utf8');
    res.on('data', c => d += c);
    res.on('end', () => resolve(d));
    res.on('error', reject);
  });
}

const esperar = ms => new Promise(r => setTimeout(r, ms));

// ── DOWNLOAD COM RITMO, RETOMADA E TENTATIVAS ────────────────────────────────
const DOWNLOAD_CANCELADO = 'download cancelado: a tela mudou';
let cancelarDownload = null;

// Conferência: o servidor manda o SHA-256 de cada mídia na programação. Antes só o
// tamanho era conferido, e um arquivo do tamanho certo com bytes errados ia para o ar.
const SHA256_VALIDO = /^[0-9a-f]{64}$/;
const CONFERENCIA_FALHOU = 'CORPTV_CONFERENCIA';
function sha256DoArquivo(arquivo) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const leitura = fs.createReadStream(arquivo, { highWaterMark: 1024 * 1024 });
    leitura.on('data', pedaco => hash.update(pedaco));
    leitura.on('end', () => resolve(hash.digest('hex')));
    leitura.on('error', reject);
  });
}

function fecharArquivo(stream) {
  return new Promise(resolve => {
    if (stream.closed) return resolve();
    stream.once('close', resolve);
    stream.destroy();
  });
}

// Baixa para um arquivo .parcial e só renomeia no fim. Se cair no meio, na
// próxima tentativa retoma de onde parou usando Range — não recomeça do zero.
async function baixarArquivo(urlRemota, destino, tamanhoEsperado, sha256Esperado) {
  const parcial = destino + '.parcial';
  let jaTemos = 0;
  try { jaTemos = fs.statSync(parcial).size; } catch (e) { jaTemos = 0; }
  if (jaTemos > 0 && tamanhoEsperado && jaTemos >= tamanhoEsperado) {
    try { fs.unlinkSync(parcial); } catch (e) {}
    jaTemos = 0;
  }

  const cabecalhos = jaTemos > 0 ? { Range: 'bytes=' + jaTemos + '-' } : {};
  const res = await pedir(urlRemota, { method: 'GET', headers: cabecalhos });

  if (jaTemos > 0 && res.statusCode !== 206) {
    // Servidor não aceitou retomar: recomeça limpo.
    res.destroy();
    try { fs.unlinkSync(parcial); } catch (e) {}
    return baixarArquivo(urlRemota, destino, tamanhoEsperado, sha256Esperado);
  }
  if (res.statusCode !== 200 && res.statusCode !== 206) {
    res.destroy();
    throw new Error('HTTP ' + res.statusCode);
  }

  if (jaTemos > 0) log('INFO', 'retomando download', { arquivo: path.basename(destino), de: jaTemos });

  const saida = fs.createWriteStream(parcial, { flags: jaTemos > 0 ? 'a' : 'w' });
  const inicio = Date.now();
  let recebido = 0;
  // Troca de tela no painel: quem chamar isto interrompe este download.
  cancelarDownload = () => res.destroy(new Error(DOWNLOAD_CANCELADO));

  // Controle de ritmo que se autocorrige: a cada bloco, calcula quanto tempo
  // o total recebido DEVERIA ter levado no limite configurado e, se chegou
  // rápido demais, pausa a diferença. Como olha o acumulado e não uma janela
  // isolada, o excesso de um bloco é compensado no seguinte e a taxa converge
  // para o valor pedido em vez de ficar sempre um pouco acima.
  try {
    await new Promise((resolve, reject) => {
      res.on('data', pedaco => {
        recebido += pedaco.length;
        andamento.atual = jaTemos + recebido;
        saida.write(pedaco);
        if (LIMITE_BYTES_S <= 0) return;
        const devidoMs = (recebido / LIMITE_BYTES_S) * 1000;
        const decorridoMs = Date.now() - inicio;
        const atraso = Math.round(devidoMs - decorridoMs);
        if (atraso > 0) {
          res.pause();
          setTimeout(() => res.resume(), atraso);
        }
      });
      res.on('end', resolve);
      res.on('error', reject);
      // Conexão que cai sem "end": a resposta fecha incompleta.
      res.on('close', () => { if (!res.complete) reject(new Error('conexao interrompida')); });
      saida.on('error', reject);
    });
  } catch (err) {
    res.destroy();
    // Fecha o arquivo em qualquer falha: antes cada queda de rede deixava um
    // descritor aberto, e muitas quedas esgotariam o limite do sistema. O que já
    // foi gravado fica no .parcial para retomar.
    await fecharArquivo(saida);
    throw err;
  } finally {
    cancelarDownload = null;
  }

  await new Promise(r => saida.end(r));

  const total = jaTemos + recebido;
  if (tamanhoEsperado && total !== tamanhoEsperado) {
    throw new Error('tamanho nao confere: ' + total + ' de ' + tamanhoEsperado);
  }

  // Confere antes de pôr no lugar: arquivo com defeito não substitui o que está na
  // TV. O .parcial sai junto, porque retomar em cima de bytes errados repetiria o erro.
  if (sha256Esperado && await sha256DoArquivo(parcial) !== sha256Esperado) {
    try { fs.unlinkSync(parcial); } catch (e) {}
    const err = new Error('arquivo baixado nao confere com o servidor');
    err.code = CONFERENCIA_FALHOU;
    throw err;
  }

  // No Windows, renomear por cima de um arquivo que o navegador está lendo
  // falha com EPERM/EBUSY (no Linux não). Na prática quase não acontece — cada
  // upload no servidor gera um nome UUID novo — mas se acontecer, tenta de novo
  // por alguns segundos em vez de perder o download inteiro.
  let renomeado = false;
  for (let tentativa = 0; tentativa < 10 && !renomeado; tentativa++) {
    try { fs.renameSync(parcial, destino); renomeado = true; }
    catch (err) {
      if (tentativa === 9) throw new Error('nao consegui substituir o arquivo em uso: ' + err.code);
      await esperar(1000);
    }
  }
  const seg = (Date.now() - inicio) / 1000;
  log('INFO', 'download concluido', {
    arquivo: path.basename(destino),
    mb: +(total / 1048576).toFixed(1),
    seg: +seg.toFixed(1),
    mbps: +((recebido * 8) / seg / 1e6).toFixed(2)
  });
  return total;
}

// Tenta várias vezes, esperando cada vez mais entre elas (1s, 2s, 5s, 10s, 30s).
async function baixarComTentativas(urlRemota, destino, tamanho, sha256) {
  const esperas = [1000, 2000, 5000, 10000, 30000];
  for (let i = 0; i <= esperas.length; i++) {
    try {
      return await baixarArquivo(urlRemota, destino, tamanho, sha256);
    } catch (err) {
      // Tela trocada, disco cheio ou arquivo que não confere: tentar de novo já o
      // mesmo arquivo não resolve (e baixar tudo de novo seis vezes gastaria o Wi-Fi).
      if (err.message === DOWNLOAD_CANCELADO || err.code === 'ENOSPC' || err.code === CONFERENCIA_FALHOU) throw err;
      if (i === esperas.length) {
        log('AVISO', 'download falhou apos seis tentativas; retomo no proximo ciclo', {
          arquivo: path.basename(destino), erro: err.message
        });
        // Mantém o .parcial para a próxima sincronização retomar por Range.
        throw err;
      }
      log('AVISO', 'download falhou, vou tentar de novo', {
        arquivo: path.basename(destino), erro: err.message, proxima_em_s: esperas[i] / 1000
      });
      await esperar(esperas[i]);
    }
  }
}

// ── SINCRONIZAÇÃO ────────────────────────────────────────────────────────────
function lerPlaylistSalva() {
  try {
    const salva = JSON.parse(fs.readFileSync(arqPlaylist, 'utf8'));
    if (telaAtual && salva.screen && salva.screen.id === telaAtual && Array.isArray(salva.slides)) return salva;
  } catch (e) { /* sem programação local */ }
  return null;
}
let playlistLocal = lerPlaylistSalva();   // playlist já com caminhos locais
let sincronizando = false;
// Quanto da tela atual já está no cartão. Vai no registro (o painel mostra
// "recebendo 35%" ou "toca mesmo sem rede") e vira aviso na própria TV enquanto o
// primeiro vídeo de uma tela ainda está chegando — antes era uma tela preta.
const andamento = { tela: null, sincronizado: false, slides: 0, emCurso: false, falhou: false, erro: null, total: 0, feito: 0, atual: 0 };

function percentualBaixado() {
  if (!andamento.total) return 0;
  const p = Math.floor(((andamento.feito + andamento.atual) / andamento.total) * 100);
  return andamento.emCurso ? Math.min(99, p) : Math.min(100, p);
}

function espacoLivreMb() {
  try {
    const s = fs.statfsSync(CONFIG.pasta);
    return Math.floor((s.bavail * s.bsize) / 1048576);
  } catch (e) { return null; }
}

let ultimaLeituraTermica = -Infinity;
let cacheTermico = {};

// Calor e fonte fraca, lidos de arquivos do sistema que qualquer usuário lê. O
// vcgencmd não serve aqui: o agente roda com usuário próprio, sem acesso a /dev/vcio
// (só do root; conferido na Pi). Sem comando externo, nada segura o agente.
// Medido na Pi da comunicação: 76 °C e velocidade reduzida por calor.
function lerArquivoDoSistema(caminho) {
  try { return String(fs.readFileSync(caminho, 'utf8')).trim(); } catch (_) { return null; }
}

function saudeTermica() {
  const agora = Date.now();
  if (agora - ultimaLeituraTermica < 60000) return { ...cacheTermico };
  ultimaLeituraTermica = agora;
  const r = {};
  const texto = lerArquivoDoSistema('/sys/class/thermal/thermal_zone0/temp');
  if (texto !== null && /^\d+$/.test(texto) && Number(texto) <= 120000) {
    r.temperatura_c = Math.round(Number(texto) / 1000);
    // A Pi 4 reduz a velocidade sozinha a partir de 80 °C.
    r.limitada = Number(texto) >= 80000;
  }
  // Subtensão (fonte fraca ou cabo ruim): sensor rpi_volt, 1 = abaixo do mínimo agora.
  let sensores = [];
  try { sensores = fs.readdirSync('/sys/class/hwmon'); } catch (_) { /* fora de uma Pi */ }
  for (const h of sensores) {
    if (lerArquivoDoSistema('/sys/class/hwmon/' + h + '/name') !== 'rpi_volt') continue;
    const alarme = lerArquivoDoSistema('/sys/class/hwmon/' + h + '/in0_lcrit_alarm');
    if (alarme === '0' || alarme === '1') r.subtensao = alarme === '1';
  }
  cacheTermico = r;
  return { ...cacheTermico };
}

function situacaoAtual() {
  const termica = saudeTermica();
  if (!telaAtual) return { estado: 'sem_tela', ...termica };
  const base = { livre_mb: espacoLivreMb(), total_mb: Math.round(andamento.total / 1048576), ...termica };
  const daTela = andamento.tela === telaAtual;
  if (daTela && andamento.emCurso) return Object.assign(base, { estado: 'baixando', percentual: percentualBaixado() });
  if (daTela && andamento.falhou) return Object.assign(base, { estado: 'falha', percentual: percentualBaixado(), erro: andamento.erro });
  if (daTela && andamento.sincronizado && andamento.slides === 0) return Object.assign(base, { estado: 'vazio' });
  return Object.assign(base, { estado: 'pronto' });
}

// Texto que a TV mostra quando ainda não tem nada desta tela para tocar.
function avisoDaTela() {
  if (!telaAtual || andamento.tela !== telaAtual) return null;
  if (andamento.emCurso) return 'Preparando esta TV: recebendo o conteúdo (' + percentualBaixado() + '%). Depois ele toca mesmo sem rede.';
  if (andamento.falhou) return 'Esta TV ainda não recebeu o conteúdo. Confira a rede; ela tenta de novo sozinha.';
  return null;
}
let sincronizarDeNovo = false; // troca de tela chegou no meio de uma sincronização

function nomeLocal(urlRemota) {
  return path.basename(new URL(urlRemota, CONFIG.servidor).pathname);
}

// Mídia baixada antes da conferência existir: o hash é calculado uma vez no próprio
// cartão (sem rede) e lembrado enquanto o arquivo não mudar.
const hashNoCartao = new Map();
async function sha256Guardado(nome, arquivo) {
  const { mtimeMs } = fs.statSync(arquivo);
  const lembrado = hashNoCartao.get(nome);
  if (lembrado && lembrado.mtimeMs === mtimeMs) return lembrado.sha256;
  const sha256 = await sha256DoArquivo(arquivo);
  hashNoCartao.set(nome, { mtimeMs, sha256 });
  return sha256;
}

// Arquivo que chegou com defeito duas vezes seguidas espera 30 min antes de outra
// tentativa: se o problema não é passageiro, baixar de novo a cada minuto só
// gastaria o Wi-Fi do prédio.
const ESPERA_APOS_DEFEITO_MS = 30 * 60 * 1000;
const defeitos = new Map();

// semEspera: troca de tela feita no painel. A espera aleatória existe para várias
// TVs não baixarem o mesmo vídeo novo ao mesmo tempo; numa troca, é um aparelho só.
async function sincronizar(opcoes = {}) {
  if (sincronizando) {
    if (opcoes.semEspera) sincronizarDeNovo = true;
    return;
  }
  sincronizando = true;
  const tela = telaAtual;
  try {
    if (!tela) { playlistLocal = null; return; }
    const consultadoEm = Date.now();
    const res = await pedir(CONFIG.servidor + '/api/player/' + encodeURIComponent(tela));
    if (res.statusCode !== 200) { res.destroy(); throw new Error('HTTP ' + res.statusCode); }
    const dados = JSON.parse(await lerTudo(res));
    const estado = lerEstado();
    const slides = dados.slides || [];
    const mesmaTela = !!(playlistLocal && playlistLocal.screen && playlistLocal.screen.id === tela);

    // Os ajustes da tela (volume, pedido de recarregar) chegam ao player já,
    // sem esperar o download de uma mídia nova terminar.
    if (mesmaTela && dados.screen) playlistLocal.screen = dados.screen;

    // Antes de baixar, libera o que não está na programação nova nem na TV agora
    // (e downloads pela metade abandonados): disco cheio não pode impedir a própria
    // limpeza, que antes só rodava depois de baixar tudo.
    liberarEspaco(slides);

    // 1ª etapa: confere tudo o que a tela precisa (HEAD barato, sem baixar nada).
    // Com o tamanho de tudo à mão, o andamento mostrado no painel e na TV é exato.
    const itens = [];
    for (const slide of slides) {
      if (tela !== telaAtual) break;
      if (!slide.url) continue;
      const nome = nomeLocal(slide.url);
      const destino = path.join(CONFIG.pasta, nome);
      const urlRemota = CONFIG.servidor + slide.url;
      // Servidor antigo ou hash ainda não calculado: confere só o tamanho, como antes.
      const sha256 = SHA256_VALIDO.test(slide.sha256 || '') ? slide.sha256 : null;

      let etag = null, tamanho = null, headFalhou = false;
      try {
        const h = await pedir(urlRemota, { method: 'HEAD' });
        h.resume();
        if (h.statusCode !== 200) throw new Error('HTTP ' + h.statusCode);
        etag = h.headers.etag || null;
        tamanho = h.headers['content-length'] ? parseInt(h.headers['content-length'], 10) : null;
      } catch (e) {
        headFalhou = true;
        log('AVISO', 'nao consegui consultar a midia', { arquivo: nome, erro: e.message });
      }

      const temArquivo = fs.existsSync(destino);
      const tamanhoLocal = temArquivo ? fs.statSync(destino).size : 0;
      const registro = estado[nome];
      // Sem confirmação do servidor, conserva a mídia completa já registrada.
      // Um arquivo sem registro ainda precisa ser baixado e conferido.
      let atualizado = temArquivo && registro && (headFalhou ||
                       (registro.etag === etag && (!tamanho || tamanhoLocal === tamanho)));
      // Com a conferência, o registro tem de ter o mesmo hash. Mídia baixada antes
      // dela é conferida no cartão; se não bater, baixa de novo.
      if (atualizado && sha256 && registro.sha256 !== sha256) {
        const local = registro.sha256 ? null : await sha256Guardado(nome, destino).catch(() => null);
        if (local === sha256) {
          const atual = lerEstado();
          if (atual[nome]) { atual[nome].sha256 = sha256; salvarEstado(atual); }
        } else {
          atualizado = false;
          if (!registro.sha256) log('AVISO', 'midia guardada no cartao nao confere com o servidor; baixando de novo', { arquivo: nome });
        }
      }
      itens.push({ nome, destino, urlRemota, etag, tamanho, sha256, temArquivo, atualizado, tamanhoLocal });
    }
    if (tela !== telaAtual) return;

    const pendentes = itens.filter(i => !i.atualizado);
    Object.assign(andamento, {
      tela, sincronizado: true, slides: slides.length, emCurso: pendentes.length > 0, falhou: false, erro: null, atual: 0,
      total: itens.reduce((t, i) => t + (i.atualizado ? i.tamanhoLocal : (i.tamanho || 0)), 0),
      feito: itens.reduce((t, i) => t + (i.atualizado ? i.tamanhoLocal : 0), 0)
    });

    // 2ª etapa: baixa o que falta.
    for (const item of pendentes) {
      const { nome, destino, urlRemota, etag, tamanho, sha256 } = item;
      const defeito = defeitos.get(nome);
      if (defeito && defeito.sha256 === sha256 && Date.now() < defeito.ate) {
        andamento.falhou = true;
        andamento.erro = 'arquivo chegou com defeito; nova tentativa em ' + Math.ceil((defeito.ate - Date.now()) / 60000) + ' min';
        continue;
      }
      if (item.temArquivo) log('INFO', 'midia mudou no servidor, baixando de novo', { arquivo: nome });
      else log('INFO', 'midia nova, baixando', { arquivo: nome, mb: tamanho ? +(tamanho / 1048576).toFixed(1) : '?' });

      // Espalha o início: com vários aparelhos, evita todos baixarem juntos.
      const jitter = opcoes.semEspera ? 0 : Math.floor(Math.random() * CONFIG.jitterMaxS * 1000);
      if (jitter) { log('INFO', 'aguardando para espalhar a carga', { seg: Math.round(jitter / 1000) }); await esperar(jitter); }

      if (tela !== telaAtual) break;

      // Uma mídia que falha não trava as outras nem a atualização da programação:
      // antes, uma falha aqui pulava direto para "sem contato com o servidor".
      try {
        await baixarComTentativas(urlRemota, destino, tamanho, sha256);
        const final = tamanho || fs.statSync(destino).size;
        // Grava por cima do que está no disco agora: a limpeza do início do ciclo já
        // tirou de lá a mídia apagada, e regravar a lista lida antes dela trazia de
        // volta o registro de um vídeo que não existe mais no cartão.
        const atual = lerEstado();
        atual[nome] = { etag, tamanho: final, ...(sha256 && { sha256 }), em: new Date().toISOString() };
        salvarEstado(atual);
        defeitos.delete(nome);
        andamento.feito += final;
      } catch (err) {
        if (err.message === DOWNLOAD_CANCELADO) break;
        andamento.falhou = true;
        andamento.erro = String(err.message || '').slice(0, 100);
        log('AVISO', 'nao consegui baixar a midia; sigo com o resto', { arquivo: nome, erro: err.message, codigo: err.code || null });
        if (err.code === CONFERENCIA_FALHOU) {
          const anterior = defeitos.get(nome);
          const vezes = anterior && anterior.sha256 === sha256 ? anterior.vezes + 1 : 1;
          defeitos.set(nome, { sha256, vezes, ate: vezes >= 2 ? Date.now() + ESPERA_APOS_DEFEITO_MS : 0 });
        }
        // Disco cheio: tira também o que está na tela mas saiu da programação.
        if (err.code === 'ENOSPC') limparAntigos(slides);
      } finally {
        andamento.atual = 0;
      }
    }
    andamento.emCurso = false;

    // A tela mudou de novo enquanto baixava: esta programação já não vale.
    if (tela !== telaAtual) return;

    // Playlist com caminhos locais: só entra o que já está no disco.
    const prontos = slides.filter(s => !s.url || fs.existsSync(path.join(CONFIG.pasta, nomeLocal(s.url))));
    // Troca de tela com nada da nova pronto ainda: a TV segue na tela anterior em
    // vez de ficar preta com "sem conteúdo" enquanto baixa.
    if (!mesmaTela && prontos.length === 0 && slides.length > 0 && playlistLocal && playlistLocal.slides.length) {
      log('INFO', 'mantendo a tela anterior ate a nova ficar pronta', { tela });
      return;
    }
    playlistLocal = {
      screen: dados.screen,
      // Instante da consulta ao servidor: é dele que conta a validade de cada slide.
      salvo_em: consultadoEm,
      slides: prontos.map(s => s.url ? Object.assign({}, s, { url: '/midia/' + nomeLocal(s.url) }) : s)
    };
    try { fs.writeFileSync(arqPlaylist, JSON.stringify(playlistLocal)); } catch (e) {}

    const faltando = slides.length - prontos.length;
    if (faltando > 0) log('INFO', 'programacao parcial', { prontos: prontos.length, baixando: faltando });

    limparAntigos(slides);
  } catch (err) {
    log('AVISO', 'sem contato com o servidor, seguindo com o que esta no disco', { erro: err.message });
    if (!playlistLocal && telaAtual) {
      // Só a cópia da tela atual: se a tela foi trocada, a lista antiga não vale.
      playlistLocal = lerPlaylistSalva();
    }
  } finally {
    sincronizando = false;
    if (sincronizarDeNovo) {
      sincronizarDeNovo = false;
      setImmediate(() => sincronizar({ semEspera: true }));
    }
  }
}

// Apaga a mídia (e o download pela metade dela, ".parcial") que o filtro mandar.
// Só mídia: a pasta também guarda a identidade do aparelho, a programação e a
// cópia do player que deixa a TV funcionar sem rede — apagar isso fazia a Pi
// "esquecer" quem é e perder o player offline a cada troca de conteúdo.
function removerMidias(remover) {
  let removidos = 0;
  for (const arq of fs.readdirSync(CONFIG.pasta)) {
    const base = arq.endsWith('.parcial') ? arq.slice(0, -'.parcial'.length) : arq;
    if (!TIPOS[path.extname(base).toLowerCase()] || !remover(base)) continue;
    try { fs.unlinkSync(path.join(CONFIG.pasta, arq)); removidos++; } catch (e) {}
  }
  const estado = lerEstado();
  let estadoMudou = false;
  for (const nome of Object.keys(estado)) {
    if (!remover(nome)) continue;
    delete estado[nome];
    estadoMudou = true;
  }
  if (estadoMudou) salvarEstado(estado);
  return removidos;
}

// Remove mídia que saiu da programação, para o disco não encher com o tempo.
function limparAntigos(slides) {
  const usados = new Set(slides.filter(s => s.url).map(s => nomeLocal(s.url)));
  const removidos = removerMidias(nome => !usados.has(nome));
  if (removidos) log('INFO', 'midia antiga removida', { arquivos: removidos });
}

// Antes de baixar: guarda só o que a programação nova usa e o que está na TV agora
// (numa troca de tela, a anterior segue no ar até a nova ficar pronta).
function liberarEspaco(slides) {
  const manter = new Set(slides.filter(s => s.url).map(s => nomeLocal(s.url)));
  if (playlistLocal) playlistLocal.slides.filter(s => s.url).forEach(s => manter.add(path.basename(s.url)));
  const removidos = removerMidias(nome => !manter.has(nome));
  if (removidos) log('INFO', 'espaco liberado antes de baixar', { arquivos: removidos });
}

// ── HEARTBEAT ────────────────────────────────────────────────────────────────
// Só repassa o aviso que o player manda: "Online" no painel tem de querer dizer
// "a TV está exibindo". Se o agente avisasse sozinho, o painel mostraria a tela
// online com o navegador fechado e a TV preta.
// IP deste aparelho na rede local, para o TI achar a Pi pelo painel (Aparelhos)
// em vez de adivinhar. Cabo antes de Wi-Fi; nunca o endereço interno.
function ipLocal() {
  const redes = os.networkInterfaces();
  const cabo = nome => /^(eth|en)/.test(nome) ? 0 : 1;
  const nomes = Object.keys(redes).sort((a, b) => cabo(a) - cabo(b));
  for (const nome of nomes) {
    for (const r of redes[nome] || []) {
      if ((r.family === 'IPv4' || r.family === 4) && !r.internal) return r.address;
    }
  }
  return null;
}

// ── REGISTRO NO PAINEL ───────────────────────────────────────────────────────
// A cada 15 s o aparelho diz ao servidor que está ligado e pergunta qual tela deve
// exibir. Servidor antigo (sem essa rota) ou fora do ar: segue com a última tela
// conhecida. Trocou a tela no painel: sincroniza na hora, sem esperar o ciclo.
async function registrar() {
  try {
    const corpo = JSON.stringify({ id: aparelho.id, nome: os.hostname(), ip: ipLocal(), tela_local: CONFIG.tela, situacao: situacaoAtual() });
    const res = await pedir(CONFIG.servidor + '/api/aparelhos/registro', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(corpo) },
      corpo
    });
    if (res.statusCode !== 200) { res.resume(); return; }
    const nova = JSON.parse(await lerTudo(res)).screen_id || '';
    if (nova === telaAtual) return;
    log('INFO', nova ? 'tela escolhida no painel' : 'painel tirou a tela deste aparelho', { de: telaAtual || null, para: nova || null });
    telaAtual = nova;
    // Sem tela: aviso de "escolha a tela". Com tela nova: a anterior segue no ar
    // até a nova estar pronta (ver sincronizar).
    if (!nova) playlistLocal = null;
    salvarAparelho();
    // Um download da tela anterior não serve mais: interrompe e começa a nova já.
    if (cancelarDownload) cancelarDownload();
    sincronizar({ semEspera: true });
  } catch (e) { /* sem servidor: segue com a última tela conhecida */ }
}

async function heartbeat() {
  // Avisa a tela que está de fato na TV: numa troca, a anterior segue no ar até a
  // nova ficar pronta, e o painel não pode dar a nova como exibindo antes da hora.
  const exibida = playlistLocal && playlistLocal.screen && playlistLocal.screen.id ? playlistLocal.screen.id : telaAtual;
  if (!exibida) return;
  try {
    const corpo = JSON.stringify({ screen_id: exibida });
    const res = await pedir(CONFIG.servidor + '/api/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(corpo) },
      corpo
    });
    res.resume();
  } catch (e) { /* servidor fora do ar: silencioso, tenta de novo depois */ }
}

// ── SERVIDOR LOCAL ───────────────────────────────────────────────────────────
const TIPOS = { '.mp4': 'video/mp4', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
let paginaPlayer = null;
const arqPlayer = path.join(CONFIG.pasta, 'player.html');

// Baixa de novo a página do player de tempos em tempos. Antes ela era lida uma
// vez só, quando o agente subia: qualquer correção publicada no servidor só
// chegava à TV reiniciando o aparelho. O navegador pega a versão nova no
// recarregamento da meia-noite (ou num reinício).
async function atualizarPlayer() {
  try {
    // A página do player é a mesma para qualquer tela.
    const res = await pedir(CONFIG.servidor + '/player/' + encodeURIComponent(telaAtual || 'aparelho'));
    if (res.statusCode !== 200) { res.destroy(); return false; }
    const html = await lerTudo(res);
    if (html !== paginaPlayer) {
      const primeira = paginaPlayer === null;
      paginaPlayer = html;
      fs.writeFileSync(arqPlayer, html);
      if (!primeira) log('INFO', 'pagina do player atualizada', { bytes: Buffer.byteLength(html) });
    }
    return true;
  } catch (e) {
    return false;
  }
}

async function obterPlayer() {
  if (paginaPlayer) return paginaPlayer;
  try {
    paginaPlayer = fs.readFileSync(arqPlayer, 'utf8');
    return paginaPlayer;
  } catch (e) { /* sem cópia local */ }
  if (await atualizarPlayer()) return paginaPlayer;
  // Sem servidor e sem cópia: mostra o aviso, mas não o guarda. Antes ele ficava
  // fixo na memória e a TV seguia no erro mesmo depois de o servidor voltar. E a
  // própria página tenta de novo a cada 30 s: sem isso, o navegador ficava no aviso
  // para sempre, porque ninguém recarrega a TV.
  return '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta http-equiv="refresh" content="30"></head>' +
    '<body style="margin:0;background:#000"><h1 style="color:#fff;font-family:sans-serif;padding:24px">' +
    'CorporTV: sem contato com o servidor e sem cópia local do player. Tentando de novo a cada 30 segundos.</h1></body></html>';
}

// Sem rede, a Pi segue na última programação — mas só com o que ainda está dentro
// da validade que o servidor mandou (cache_for_ms, contada da consulta). Conteúdo
// vencido sai da TV mesmo com a rede fora. Online isso não muda nada: a programação
// é renovada a cada minuto.
function programacaoValida(p) {
  if (!p || !p.salvo_em) return p;
  const agora = Date.now();
  const slides = p.slides.filter(s => s.cache_for_ms === null || s.cache_for_ms === undefined ||
                                      p.salvo_em + s.cache_for_ms > agora)
    .map(s => s.cache_for_ms === null || s.cache_for_ms === undefined ? s :
      Object.assign({}, s, { cache_for_ms: Math.max(0, p.salvo_em + s.cache_for_ms - agora) }));
  // O navegador guarda uma cópia com o relógio dele: manda só a validade restante.
  return Object.assign({}, p, { slides });
}

function paginaAguardando() {
  const nome = os.hostname().replace(/[^\w .-]/g, '');
  return '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta http-equiv="refresh" content="30">' +
    '<title>CorporTV</title></head><body style="margin:0;height:100vh;display:flex;align-items:center;' +
    'justify-content:center;background:#000;color:#fff;font-family:sans-serif;text-align:center">' +
    '<div><h1 style="font-size:48px;margin:0 0 16px">CorporTV</h1>' +
    '<p style="font-size:28px">Este aparelho (<b>' + nome + '</b>) está pronto.</p>' +
    '<p style="font-size:24px;color:#aaa">Falta escolher a tela: no painel, Telas → Aparelhos.</p></div></body></html>';
}

async function atender(req, res) {
  const u = new URL(req.url, 'http://127.0.0.1');
  let caminho;
  try { caminho = decodeURIComponent(u.pathname); } catch (e) {
    res.writeHead(400); return res.end('Endereco invalido');
  }

  // A programação: sempre a versão local, com os arquivos que já estão no disco.
  if (caminho.startsWith('/api/player/')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    // Sem tela: a marca de recarga muda e o player aberto recarrega, caindo no aviso
    // de "aguardando tela" em vez de ficar numa lista vazia.
    if (!telaAtual) return res.end(JSON.stringify({ screen: { id: '', reload_at: 'aguardando-tela' }, slides: [] }));
    const programa = programacaoValida(playlistLocal) || { screen: { id: telaAtual }, slides: [] };
    const aviso = programa.slides.length ? null : avisoDaTela();
    return res.end(JSON.stringify(aviso ? Object.assign({}, programa, { aviso }) : programa));
  }

  // Heartbeat: o player chama a cada 20 s; repassamos ao servidor.
  if (caminho === '/api/heartbeat') {
    req.resume();
    heartbeat();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end('{"ok":true}');
  }

  // Mídia: direto do disco, na velocidade do disco. Zero rede.
  if (caminho.startsWith('/midia/')) {
    const nome = path.basename(caminho);
    const arquivo = path.join(CONFIG.pasta, nome);
    const ext = path.extname(nome).toLowerCase();
    if (!TIPOS[ext] || !fs.existsSync(arquivo)) { res.writeHead(404); return res.end(); }
    const info = fs.statSync(arquivo);
    if (!info.isFile() || info.size === 0) { res.writeHead(404); return res.end(); }
    let inicio = 0, fim = info.size - 1;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (!m || (!m[1] && !m[2]) || (!m[1] && Number(m[2]) === 0)) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + info.size });
        return res.end();
      }
      if (m) {
        if (m[1] === '') inicio = Math.max(0, info.size - parseInt(m[2], 10));
        else { inicio = parseInt(m[1], 10); if (m[2] !== '') fim = Math.min(parseInt(m[2], 10), info.size - 1); }
      }
      if (isNaN(inicio) || inicio > fim || inicio >= info.size) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + info.size });
        return res.end();
      }
      res.writeHead(206, {
        'Content-Type': TIPOS[ext], 'Accept-Ranges': 'bytes',
        'Content-Range': 'bytes ' + inicio + '-' + fim + '/' + info.size,
        'Content-Length': fim - inicio + 1
      });
    } else {
      res.writeHead(200, { 'Content-Type': TIPOS[ext], 'Accept-Ranges': 'bytes', 'Content-Length': info.size });
    }
    if (req.method === 'HEAD') return res.end();
    const leitura = fs.createReadStream(arquivo, { start: inicio, end: fim });
    res.on('close', () => leitura.destroy());
    leitura.on('error', err => {
      log('AVISO', 'falha ao ler midia local', { arquivo: nome, erro: err.message });
      res.destroy();
    });
    return leitura.pipe(res);
  }

  // Situação do agente, para conferir de fora.
  if (caminho === '/status') {
    const estado = lerEstado();
    const arquivos = Object.keys(estado).map(k => ({
      arquivo: k, mb: +(estado[k].tamanho / 1048576).toFixed(1),
      no_disco: fs.existsSync(path.join(CONFIG.pasta, k))
    }));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      aparelho: aparelho.id, nome: os.hostname(), ip: ipLocal(),
      tela: telaAtual || null, servidor: CONFIG.servidor,
      limite_mbps: CONFIG.limiteMbps,
      baixando: sincronizando,
      conteudos_prontos: playlistLocal ? playlistLocal.slides.length : 0,
      arquivos
    }, null, 2));
  }

  // Ainda sem tela escolhida: a TV mostra como resolver, e confere de novo sozinha.
  if (!telaAtual) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(paginaAguardando());
  }

  // Qualquer outra coisa: o player.
  const html = await obterPlayer();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

const servidor = http.createServer((req, res) => {
  atender(req, res).catch(err => {
    log('ERRO', 'falha ao atender pedido local', { erro: err.message });
    if (res.headersSent) return res.destroy();
    res.writeHead(500); res.end('Erro ao atender pedido local');
  });
});

servidor.listen(CONFIG.porta, '127.0.0.1', () => {
  log('INFO', 'agente iniciado', {
    aparelho: aparelho.id, tela: telaAtual || null, servidor: CONFIG.servidor,
    endereco: 'http://127.0.0.1:' + CONFIG.porta,
    limite_mbps: CONFIG.limiteMbps, cache: CONFIG.pasta
  });
  // Primeiro descobre a tela no painel, depois sincroniza.
  registrar().finally(() => sincronizar());
  setInterval(registrar, CONFIG.intervaloRegistroS * 1000);
  setInterval(sincronizar, CONFIG.intervaloProgramacaoS * 1000);
  atualizarPlayer();
  setInterval(atualizarPlayer, CONFIG.intervaloPlayerS * 1000);
});

function encerrar(sinal) {
  log('INFO', 'encerrando', { sinal });
  servidor.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => encerrar('SIGTERM'));
process.on('SIGINT', () => encerrar('SIGINT'));
process.on('uncaughtException', err => {
  log('ERRO', 'falha inesperada - encerrando para reiniciar', { msg: err.message });
  console.error(err.stack);
  process.exit(1);
});
