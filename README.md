# CorporTV

[![CI](https://github.com/enzo-going/corptv/actions/workflows/ci.yml/badge.svg)](https://github.com/enzo-going/corptv/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/enzo-going/corptv?display_name=tag)](https://github.com/enzo-going/corptv/releases)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Express](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)](https://expressjs.com/)
[![License: MIT](https://img.shields.io/github/license/enzo-going/corptv)](LICENSE)

Digital signage leve para distribuir conteúdo em TVs corporativas. O painel centraliza conteúdo, playlists e agendamentos; cada tela abre uma URL permanente e recebe mudanças sem precisar ser reiniciada, direto no navegador de uma TV Box ou num Raspberry Pi com o [agente local](#agente-local-nos-aparelhos), que exibe a mídia do disco e tira o vídeo da rede.

![Visão geral do painel do CorporTV, com telas online, programação no ar e conteúdo oculto por prazo vencido](docs/assets/painel.png)

## Por que o projeto existe

Atualizar TVs espalhadas manualmente gera conteúdo desatualizado, horários inconsistentes e manutenção repetitiva. O CorporTV concentra a operação em um servidor local e mantém o player simples o bastante para navegadores de TV Box.

## Destaques

- Texto, imagens JPG/PNG/WEBP e vídeos MP4
- Vídeos em loop com áudio e título oculto, fixo ou temporário com fade
- Contas individuais com perfis de TI administrador, editor e somente leitura
- Sessões protegidas, limitação de tentativas e defesa CSRF
- Senha de no mínimo 5 caracteres, derivada com `scrypt`
- Limite de requisições por IP nas rotas de mídia, páginas e autenticação
- Auditoria pesquisável de logins e alterações, com exportação CSV e verificação de integridade
- Playlists e agendamentos independentes por ambiente
- URL legível e permanente para cada dispositivo
- Agendamento por início, expiração, dias da semana e faixa de horário
- Janelas que atravessam a meia-noite com semântica previsível
- Atualização automática, heartbeat e visão consolidada da programação
- Status de cada tela com "visto há X min" e recarga do player à distância pelo painel
- Cache offline que respeita o prazo de cada conteúdo
- Agente local para Raspberry Pi ou mini PC: mídia baixada uma vez, conferida por SHA-256 e exibida do disco
- Aparelhos se registram sozinhos; a tela de cada um se escolhe no painel, sem terminal
- Vídeo fora do padrão convertido automaticamente com ffmpeg antes de ir para as TVs
- Volume de cada tela ajustado pelo painel, sem reiniciar o vídeo
- Monitor do tráfego do próprio CorporTV, minuto a minuto, com exportação para planilha
- HTTP Range, cache imutável e limite de banda por conexão para servir vídeos com eficiência
- Validação de campos, MIME e assinatura real dos uploads
- Remoção automática da mídia quando um conteúdo é excluído
- Watchdog com confirmação de falha antes de reiniciar o serviço
- Backup diário consistente de bancos e mídias, com retenção de sete snapshots
- Rotação automática dos logs operacionais

## Como funciona

```mermaid
flowchart LR
    A[Painel web] -->|conteúdo e regras| B[API Express]
    B --> C[(NeDB)]
    B --> D[Uploads locais]
    B -->|playlist ativa| E[Player da TV]
    B -.->|mídia, uma vez| G[Agente no aparelho]
    G -.->|127.0.0.1, do disco| E
    E -->|heartbeat| B
    E --> F[Cache offline com validade]
```

O servidor é a fonte da programação. A cada consulta ele calcula quais conteúdos estão ativos e por quanto tempo uma cópia offline continua válida. Assim, um conteúdo expirado sai da TV mesmo durante uma queda de rede.

## Requisitos

- Node.js 22 ou mais recente
- npm

## Início rápido

```bash
git clone https://github.com/enzo-going/corptv.git
cd corptv
npm ci
npm start
```

No primeiro início, abra `http://localhost:3000/setup` no servidor ou o endereço
HTTPS da aplicação na rede interna. Crie a conta inicial do setor de TI com o
código único gravado em `CORPTV_LOG_DIR/corptv-setup-code.txt`. O arquivo é
removido e o cadastro inicial é desativado após a criação do administrador.

Abra:

- Painel no servidor: `http://localhost:3000/painel`
- Player: `http://IP_DO_SERVIDOR:3000/player/ID_DA_TELA`
- Saúde: `http://IP_DO_SERVIDOR:3000/health`

No celular, conecte-se à rede interna e use o endereço HTTPS completo fornecido
pela TI, incluindo a porta, quando houver. Um nome curto
como `corportv` pode funcionar no PC porque o Windows completa o domínio da
empresa; o celular pode não receber essa configuração. Nesse caso, use o nome
DNS completo no endereço HTTPS. O nome completo também
depende de o Wi-Fi fornecer o DNS interno. Para manter o nome curto em todos os
dispositivos, a TI precisa conferir o DNS e o domínio de pesquisa entregue pelo
DHCP da rede. Alterar o HTML não configura a resolução de nomes do celular.

No layout móvel, os links do painel preservam o endereço usado para abrir a
aplicação, evitando trocar um IP e porta funcionais por um nome curto. No
desktop, continua valendo `CORPTV_ENDERECO_PUBLICO`, quando configurado.

Para escolher outra porta:

```powershell
$env:PORT=3100
npm start
```

## Configuração

As variáveis abaixo são opcionais. O arquivo `.env.example` serve como referência; defina-as no ambiente do processo ou do gerenciador de serviço.

| Variável | Padrão | Finalidade |
|---|---|---|
| `PORT` | `3000` | Porta HTTP |
| `CORPTV_DATA_DIR` | `./data` | Bancos NeDB persistentes |
| `CORPTV_UPLOADS_DIR` | `./public/uploads` | Imagens e vídeos |
| `CORPTV_LOG_DIR` | `./logs` | Log de acesso às mídias |
| `CORPTV_LIMITE_MBPS` | `4.5` | Limite de entrega de mídia por conexão; `0` desativa |
| `CORPTV_MEDIA_REQUESTS_PER_MINUTE` | `600` | Limite por IP para arquivos de mídia |
| `CORPTV_PAGE_REQUESTS_PER_MINUTE` | `120` | Limite por IP para páginas do player e painel |
| `CORPTV_AUTH_REQUESTS_PER_MINUTE` | `120` | Limite por IP para autenticação, usuários e auditoria |
| `CORPTV_SESSION_HOURS` | `8` | Duração máxima de uma sessão do painel |
| `CORPTV_SESSION_IDLE_MINUTES` | `60` | Expiração após inatividade |
| `CORPTV_TRUST_PROXY` | `0` | Use `1` com um proxy reverso confiável na mesma máquina que encerre HTTPS e substitua os cabeçalhos de encaminhamento |
| `CORPTV_ALLOW_INSECURE_MANAGEMENT` | `0` | Use `1` temporariamente em uma rede interna isolada durante a migração administrativa para HTTPS |
| `CORPTV_ENDERECO_PUBLICO` | vazio | Endereço que o painel usa nos links do player, ex.: `http://corportv`. Vazio = o endereço pelo qual o painel foi aberto — em produção, o valor do servidor fica em `iniciar.local.bat` (fora do repositório; modelo em `iniciar.local.exemplo.bat`) |

## Usuários e auditoria

O player das TVs, o heartbeat e a rota de saúde continuam públicos na rede
local para que as TV Boxes não precisem guardar credenciais. O painel e todas
as APIs de gestão exigem uma conta.

| Perfil | Acesso |
|---|---|
| TI administrador | Conteúdo, ambientes, telas, usuários, sessões e auditoria |
| Colaborador editor | Visualização e alterações operacionais |
| Somente leitura | Visão geral e consultas, sem qualquer alteração |

Administradores podem criar e desativar contas, redefinir senhas e encerrar
sessões. A senha precisa ter pelo menos 5 caracteres e não pode conter o nome
de usuário; trocar a senha ou mudar o perfil de alguém encerra as sessões
abertas daquela conta. Contas não são excluídas, preservando a autoria
histórica. A auditoria registra sucessos, falhas e acessos negados sem guardar
senhas, cookies ou tokens. Cada registro referencia criptograficamente o
anterior; o painel avisa se a cadeia não conferir.

## Fluxo de operação

1. Cadastre o conteúdo: texto, imagem ou vídeo.
2. Crie um ou mais ambientes, como Recepção ou Refeitório.
3. Monte a playlist de cada ambiente e defina quando cada item aparece.
4. Cadastre as telas e associe cada uma a um ambiente.
5. Abra a URL da tela no navegador da TV Box em modo quiosque.

No painel, **Conteúdo** é a biblioteca e **Ambientes** são os locais. O
agendamento pertence ao par conteúdo–ambiente, e não ao conteúdo sozinho.

## Agendamento

Todos os campos são opcionais; sem regra, o conteúdo toca sempre. A agenda
pertence ao vínculo conteúdo–ambiente, então o mesmo vídeo pode ter horários
diferentes em locais distintos.

![Janela de agendamento do CorporTV, com período, dias da semana, faixa de horário e o resumo em linguagem comum](docs/assets/agendamento.png)

O painel resume a regra em uma frase antes de salvar e recusa combinações que
nunca apareceriam, como um fim anterior ao início ou uma faixa de horário pela
metade.

| Campo | Comportamento |
|---|---|
| `starts_at` | Exibe somente depois da data e hora inicial |
| `expires_at` | Oculta depois da data e hora final |
| `days` | Dias de `0` (domingo) a `6` (sábado) |
| `time_start` / `time_end` | Janela diária no formato `HH:MM` |

Em uma janela `22:00–06:00`, o dia escolhido é aquele em que a janela começa. Portanto, “segunda-feira, 22:00–06:00” permanece ativa até 06:00 de terça-feira.

## Qualidade e testes

```bash
npm test
npm audit --omit=dev
```

## Segurança

Relate vulnerabilidades pelo canal privado descrito em [`SECURITY.md`](SECURITY.md).
A rotina e a linha de base dos controles do repositório estão em
[`docs/github-security-audit.md`](docs/github-security-audit.md).

A suíte automatizada cobre autenticação, CSRF, perfis, revogação de sessão,
auditoria, API, vínculos entre entidades, uploads falsos, limpeza de mídias,
limites de campos, texto sobre vídeos, áudio, cópia de URLs em HTTP, datas,
expiração, horários inválidos, duplicação de dias, madrugada e validade do cache
offline. O workflow de CI executa a suíte em Node.js 22 e 24.

## Estrutura

```text
corptv/
├── .github/workflows/
│   ├── ci.yml                 # suíte em Node.js 22 e 24
│   ├── codeql.yml
│   ├── dependency-review.yml
│   └── repository-hygiene.yml
├── docs/
│   ├── assets/                # imagens do README
│   └── github-security-audit.md
├── agente/                    # agente local do aparelho atrás da TV
├── ops/                       # watchdog, backup e tarefas agendadas
├── public/
│   ├── login/index.html       # login e cadastro inicial
│   ├── painel/index.html
│   ├── player/index.html
│   └── uploads/               # execução; ignorado pelo Git
├── src/
│   ├── db.js
│   ├── auth.js
│   ├── audit.js
│   ├── security.js
│   ├── scheduling.js
│   ├── server.js
│   ├── uploads.js
│   └── validation.js
├── test/
├── data/                      # execução; ignorado pelo Git
├── .env.example
├── iniciar.bat                # iniciador Windows sem loop
└── package.json
```

## Segurança e dados

Banco, uploads, logs e arquivos de ambiente não entram no repositório. Senhas
são derivadas com `scrypt`; tokens de sessão só são persistidos como SHA-256 e
o cookie é `HttpOnly` e `SameSite=Strict`. O upload exige uma combinação
permitida de extensão e MIME e também confere a assinatura binária do arquivo.

O painel e a API de gestão exigem HTTPS pela rede. Acesso direto a `localhost`
continua disponível para operação local. Configure um proxy TLS na mesma máquina,
substitua os cabeçalhos de encaminhamento, bloqueie acesso de clientes à porta do
backend e defina `CORPTV_TRUST_PROXY=1` para emitir cookies `Secure`. As rotas de
TV e mídia aceitam clientes sem sessão de gestão. Restrinja essas rotas à VLAN
das TVs ou a uma VPN quando publicar o painel. Para instalações existentes em
HTTP, `CORPTV_ALLOW_INSECURE_MANAGEMENT=1` mantém a gestão acessível durante uma
migração em rede isolada. Consulte [SECURITY.md](SECURITY.md) para reportar
vulnerabilidades.

## Agente local nos aparelhos

O navegador não baixa o vídeo na velocidade em que o assiste: ele puxa o arquivo o mais rápido que a rede permitir, e repete isso a cada volta da playlist. Com poucas telas tocando direto do servidor, o tráfego fica permanentemente no teto e qualquer oscilação vira travamento na tela.

A pasta [`agente`](agente/) resolve isso no aparelho atrás da TV (Raspberry Pi ou mini PC). O agente baixa a mídia **uma vez**, no ritmo configurado, com retomada e início espalhado entre os aparelhos, guarda no disco e serve em `127.0.0.1`. Durante a exibição o vídeo sai do disco e a rede não é usada — sobra apenas a consulta da programação, alguns KB por minuto. Medido neste ambiente: quatro TVs tocando direto do servidor ocupavam 11,6 Mb/s o tempo todo (o teto do QoS é 12); com o agente, cerca de 106 KB por hora. O player não muda: ele continua pedindo `/api/player/<tela>` e a mídia, só que ao agente.

Instalação, configuração e o checklist de campo do Raspberry Pi estão em [agente/README.md](agente/README.md) e [agente/CHECKLIST-INSTALACAO-PI.md](agente/CHECKLIST-INSTALACAO-PI.md).

## Operação no Windows

A pasta [`ops`](ops/) inclui watchdog, backup e registro das tarefas agendadas. O `iniciar.bat` abre uma única instância; o watchdog é o único responsável pelo reinício automático, evitando processos órfãos. O backup para o serviço por poucos segundos para copiar os bancos de forma consistente; as mídias imutáveis usam hardlinks NTFS, evitando duplicar gigabytes a cada dia. Consulte [ops/README.md](ops/README.md) para instalação e restauração.

## Licença

Distribuído sob a [licença MIT](LICENSE).
# Autenticação dos aparelhos

O modo autenticado é habilitado com CORPTV_DEVICE_KEYS_FILE apontando para um JSON fora do repositório, restrito à conta do servidor. O arquivo mapeia o UUID de cada aparelho ao SHA-256 de seu token. Use um token aleatório distinto de 32 bytes em base64url para cada aparelho. O UUID fica no arquivo aparelho.json do cache do agente.

Configure CORPTV_DEVICE_TOKEN no serviço do agente e use HTTPS em CORPTV_SERVIDOR. O proxy deve encaminhar HTTPS somente por uma origem local confiável, com CORPTV_TRUST_PROXY=1 quando aplicável. Atribua cada aparelho à tela no painel. A playlist e a mídia daquela tela ficam disponíveis ao agente. O painel mantém a prévia com sua própria sessão.

Provisionar os agentes antes de habilitar o arquivo no servidor evita interromper as TVs existentes. Players diretos sem sessão ou agente não funcionarão após ativar esse modo. Atualize os hashes fora do Git e reinicie o servidor para rotacionar ou remover credenciais. As cópias offline já baixadas continuam regidas pelas políticas locais de cache.
