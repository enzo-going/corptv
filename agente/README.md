# CorporTV — Agente local

Para preparar, diagnosticar e manter uma Raspberry Pi, consulte o
[guia de preparo e manutenção](RASPBERRY_CORPTV_SETUP.md), incluindo os ajustes
do instalador e como desfazê-los.

Roda no aparelho atrás da TV (Raspberry Pi, mini PC). Resolve o problema de
**pico de rede** e de **oscilação durante a exibição**.

## O problema

O navegador não baixa o vídeo na velocidade em que o assiste. Quando a TV abre
o player, ele tenta puxar o arquivo inteiro o mais rápido que a rede permitir.

Medições reais neste ambiente:

| Situação | Tráfego |
|---|---|
| 1 TV tocando direto do servidor | **11,7 Mb/s** de pico |
| 4 TVs tocando direto do servidor | **11,6 Mb/s permanentes** (teto do QoS é 12) |
| 4 TVs com agente | **~106 KB por hora** (medido) |

Com 4 telas tocando direto, a rede fica no limite o dia inteiro e qualquer
oscilação vira travamento na tela.

## A solução

```
    SERVIDOR                      APARELHO (Pi / mini PC)              TV
 http://SEU-SERVIDOR:3000                                              │
        │                                                              │
        │  1. programação (JSON, ~1 KB por minuto)                     │
        │ ───────────────────────────────────────►  agente             │
        │                                              │               │
        │  2. vídeo, UMA vez, a 2 Mb/s                 │               │
        │ ───────────────────────────────────────►  disco local        │
        │                                              │               │
        │                                    3. 127.0.0.1 ──────────► navegador
        │                                       (sem rede)              │
```

Durante a exibição o vídeo sai do disco local. **A rede não é usada.**

O player **não muda**: ele continua pedindo `/api/player/<tela>` e a mídia, só
que ao agente, que responde com os arquivos locais.

## Instalação — Raspberry Pi

No painel, abra **Aparelhos → Adicionar Raspberry** com o perfil TI para ver o
endereço do servidor. Copie a pasta `agente/` completa de uma versão do
CorporTV que você conferiu para a Raspberry. Entre na pasta e execute:

```bash
sudo env CORPTV_SERVIDOR=https://SEU-SERVIDOR bash ./preparar-pi.sh
```

Depois disso a Pi aparece sozinha em **Telas → Aparelhos**, e a tela que ela
exibe se escolhe ali, numa lista — inclusive para trocar depois, sem voltar à Pi.
Telas novas não pedem nada: `corportv/player/<tela>` já abre em qualquer aparelho.

Use a pasta `agente/` da mesma versão do servidor. O script instala o agente, a
unidade systemd e o quiosque a partir dessa pasta local. O script também:

- confere que o servidor responde;
- põe o domínio do servidor como sufixo nas redes da Pi — o nome curto
  (`corportv/`) passa a abrir no navegador, sem mexer no roteador;
- desliga a economia de energia do Wi-Fi;
- confere uma série Node.js LTS suportada (22, 24 ou 26) e registra a configuração
  do aparelho em `/etc/corptv/agente.env`.

Pode ser repetido sem risco: para trocar a tela ou atualizar o agente, rode de
novo. Mexe só na Pi — nada na rede, no roteador ou no servidor.

Conferir: `journalctl -u corptv-agente -f` e `curl localhost:8080/status`

## Instalação — mini PC / PC com Windows (um clique)

Copie esta pasta para o aparelho, clique com o **botão direito** em
`Instalar-Agente.bat` e escolha **Executar como administrador**.

O instalador confere o Node.js, valida o nome da tela contra o servidor,
instala em `C:\corptv-agente`, registra a tarefa que sobe no boot e já começa
o download.

Depois aponte o navegador da TV, em tela cheia, para **http://127.0.0.1:8080** —
e **não** mais para o endereço do servidor.

Sem Node.js no aparelho: `winget install OpenJS.NodeJS.LTS`

## Configuração

| Variável | Padrão | Para que serve |
|---|---|---|
| `CORPTV_SERVIDOR` | **obrigatório** | Endereço do servidor, ex.: `http://192.168.0.10:3000`. Sem ele o agente recusa subir, em vez de tentar um endereço chutado |
| `CORPTV_TELA` | vazio | Opcional. Tela inicial; o normal é escolher no painel (Telas → Aparelhos), que vale por cima |
| `CORPTV_PORTA` | `8080` | Porta local (só 127.0.0.1) |
| `CORPTV_CACHE` | `./cache` | Onde a mídia fica guardada |
| `CORPTV_LIMITE_MBPS` | `2` | Ritmo do download |
| `CORPTV_JITTER` | `90` | Espalha o início do download, em segundos |
| `CORPTV_INTERVALO` | `60` | De quanto em quanto tempo confere a programação |
| `CORPTV_INTERVALO_PLAYER` | `600` | De quanto em quanto tempo baixa de novo a página do player (a TV pega a versão nova no recarregamento da meia-noite) |

### Como escolher o limite

O servidor tem teto de **12 Mb/s** (política de QoS da rede).
A conta é simples: `aparelhos × limite` deve caber com folga nesse teto.

| Aparelhos | Limite recomendado | Total | Tempo para baixar 170 MB |
|---|---|---|---|
| 1–2 | 4 Mb/s | 8 Mb/s | ~6 min |
| 4 | 2 Mb/s | 8 Mb/s | ~11 min |
| 8 | 1 Mb/s | 8 Mb/s | ~23 min |

O download só acontece quando o vídeo **muda**. Demorar não é problema: a TV
continua exibindo o conteúdo anterior enquanto o novo baixa.

## O que o agente garante

- **Retomada**: se a rede cair no meio, continua de onde parou (testado
  derrubando o processo com 42 MB baixados — retomou em vez de recomeçar).
- **Tentativas espaçadas**: 1s, 2s, 5s, 10s, 30s. Não fica martelando o servidor.
- **Só troca quando muda**: compara o `ETag` e o tamanho do arquivo. Se o vídeo
  é o mesmo, não baixa nada — só o JSON de ~1 KB por minuto.
- **Arquivo incompleto ou com defeito nunca é exibido**: baixa como `.parcial` e
  só renomeia no fim, depois de conferir o tamanho e o SHA-256 que o servidor
  manda na programação. Se não bater, o arquivo é descartado; com dois defeitos
  seguidos no mesmo vídeo, espera 30 min antes de tentar de novo (não gasta o
  Wi-Fi em vão). Vídeo baixado antes da conferência é conferido uma vez no
  próprio cartão, sem usar a rede.
- **Funciona sem servidor**: se o servidor cair, continua exibindo o que está no
  disco. Ao voltar, sincroniza sozinho.
- **Espalha a carga**: com vários aparelhos ligando juntos, o jitter evita que
  todos baixem no mesmo instante.
- **Limpa o disco**: mídia que saiu da programação é apagada.
- **Heartbeat**: repassa ao servidor o aviso que o player manda a cada 20 s.
  O agente não avisa sozinho: se o navegador fechar, a tela aparece offline no
  painel em até 1 minuto, em vez de ficar "online" com a TV preta.
- **Som pela HDMI**: o quiosque escolhe a saída HDMI e deixa o volume do sistema
  em 100% a cada início. O volume de cada tela se ajusta no painel (Telas) e
  chega à TV em até 2 minutos; o controle remoto da TV continua valendo por cima.
- **Player sempre atualizado**: a página do player é baixada de novo a cada 10
  minutos, então correções publicadas no servidor chegam sem reiniciar a Pi.

## Verificação

`http://127.0.0.1:8080/status` mostra o que já está no disco e se há download
em andamento:

```json
{
  "tela": "recepcao",
  "limite_mbps": 2,
  "baixando": false,
  "conteudos_prontos": 1,
  "arquivos": [ { "arquivo": "b4ccb4c5….mp4", "mb": 170.2, "no_disco": true } ]
}
```

## Limites conhecidos

- O agente serve só em `127.0.0.1` — de propósito. Não é um servidor de rede.
- A conferência por SHA-256 só vale quando o servidor já calculou o hash do
  arquivo (logo depois do primeiro pedido de cada vídeo); até lá, e com servidor
  antigo, confere só o tamanho. O vídeo já guardado não é conferido de novo a
  cada início.
- A primeira exibição depois de trocar o vídeo espera o download terminar. É o
  comportamento desejado: melhor esperar do que exibir travando.
