# UVoz — o "Discord" da Unicopag

Plataforma de comunicação interna com:

- **Contas**: cadastro com usuário e senha (exige o código de acesso da empresa), sessões de 30 dias e limite de tentativas de login.
- **Canais de texto**: histórico no banco com rolagem infinita, "fulano está digitando…", links clicáveis, editar/apagar as próprias mensagens.
- **Mensagens diretas (DM)**: conversa privada 1:1 — clique em alguém na lista de membros ou no **+** de "Mensagens diretas".
- **Anexos e fotos de perfil**: envie imagens e arquivos em conversas; clique em uma imagem para ampliá-la e edite sua foto de perfil com recorte quadrado, visível para os demais usuários.
- **Suporte a clientes**: widget de chat para as aplicações da Unicopag; as conversas chegam na seção "Atendimento", com a fila visível para toda a equipe (veja "Suporte a clientes (widget)").
- **Central de Ajuda**: os tutoriais de integração com as plataformas parceiras (antes no Intercom) ficam em `/ajuda`, página pública com busca e um endereço por tutorial (`/ajuda/shopify`, `/ajuda/klaviyo`…); no widget de suporte ela abre dentro do próprio chat (botão **Tutoriais** no topo, atalho na tela de boas-vindas e qualquer link `/ajuda/...` enviado pelo atendente), sem tirar o cliente da conversa. O conteúdo está em `public/ajuda/tutoriais.json` e as imagens em `public/ajuda/img` (o formato está descrito no topo de `public/ajuda/ajuda.js`).
- **Leads do site**: o mesmo chat na página principal da Unicopag, para visitantes sem conta; quem escreve cai na seção "Leads", dividida entre quem atende (veja "Leads do site").
- **Redefinição de senha**: em "Esqueci minha senha" a pessoa digita o nome (ou usuário/email) e a senha nova e já entra; a exigência é a mesma do cadastro (o código de acesso da empresa, quando configurado). O administrador também pode gerar um link de uso único.
- **Respostas**: responda a qualquer mensagem, inclusive às que contêm somente anexos; a conversa mostra uma prévia da mensagem original junto da resposta.
- **Menções**: `@usuario`, `@todos`/`@everyone` com autocompletar (setas + Enter/Tab), destaque da mensagem e contador vermelho de menções no canal.
- **Não lidas e notificações**: canal em negrito, divisor "Novas mensagens", total no título da aba e notificação sonora e do navegador para DMs e menções.
- **Salas de voz e vídeo em grupo**: microfone, câmera e indicador de quem está falando.
- **Supressão de ruído com IA**: remove ventilador, ar-condicionado, teclado, zumbido e barulho de fundo do seu
  microfone antes de enviar (botão **Ruído** ou `Ctrl+B`; ligada por padrão e lembrada pelo navegador).
- **Compartilhamento de tela** (com áudio do sistema/aba quando o navegador permite). A tela compartilhada ganha destaque automaticamente.
- **Gravação das chamadas**: botões **Gravar áudio** e **Gravar vídeo** na sala, para mandar para a IA depois; todos na sala veem o aviso e as gravações ficam em **Gravações**, no topo da sala (veja "Gravação das chamadas").
- **Presença**: membros online/offline ("visto há…"), em qual sala cada um está, ícones de câmera, microfone mudo e selo "AO VIVO".
- Criação e exclusão de canais e salas, modo foco e tela cheia por participante, atalhos `Ctrl+D` (microfone), `Ctrl+E` (câmera), `Ctrl+B` (supressão de ruído) e `↑` (editar sua última mensagem), layout adaptável para desktop, notebooks, tablets, celulares e telas baixas.

## Como funciona

```
Navegador ──HTTPS (/api: login/cadastro)──► Servidor Node ──► MySQL
          ──WebSocket (Socket.io)─────────►   (chat, DMs, menções, presença, sinalização)
    ▲
    └──────── WebRTC P2P (áudio/vídeo/tela, com TURN quando preciso) ────────► Outros navegadores
```

- O servidor (`server.js`) cuida de contas, chat, presença e **sinalização** WebRTC. Áudio, vídeo e tela vão direto de um navegador para o outro (malha P2P), então o servidor é leve.
- Usuários, sessões, canais, mensagens, DMs, menções e o estado de leitura ficam no **MySQL**. As tabelas são criadas e atualizadas automaticamente na inicialização (`lib/db.js`, tabela `schema_migrations`).
- Se existir o `db.json` da versão antiga, os canais e mensagens dele são importados uma única vez (o arquivo vira `db.json.migrado`).
- As conexões de vídeo se recuperam sozinhas: reiniciam o ICE se travarem ou caírem e, se ainda assim não conectarem, são recriadas.
- **Supressão de ruído:** o áudio do microfone passa por um filtro passa-alta (corta abaixo de 90 Hz) e pelo
  [GTCRN](https://github.com/Xiaobin-Rong/gtcrn), uma rede neural leve que roda no próprio navegador em WebAssembly
  (AudioWorklet, via [`@sapphi-red/web-noise-suppressor`](https://github.com/sapphi-red/web-noise-suppressor),
  servido em `/vendor/noise`). Nada de áudio passa pelo servidor. Com a IA ligada, o filtro de ruído do navegador é
  desligado para não processar o som duas vezes; cancelamento de eco e ganho automático continuam ativos. Se o
  navegador não suportar AudioWorklet/WebAssembly, o UVoz volta sozinho para o filtro padrão do navegador.
  Em testes com ruído de ventilador, zumbido de 60 Hz e teclado, o ruído caiu cerca de 50 dB sem perda de volume
  na voz; a latência adicionada é de ~30 ms.
- **Desempenho:**
  - *Carregamento:* o `index.html` é sempre revalidado e aponta para `app.js`, `rtc.js` e `styles.css` com
    `?v=<hash do conteúdo>`; com o hash certo eles saem com cache de 1 ano (o hash muda a cada deploy, então não é
    preciso limpar cache). O cliente Socket.io é o minificado, em `/vendor/socket.io`. Quem já tem sessão vê a casca
    do app na hora, e as mensagens da conversa aberta chegam junto do estado inicial (sem ida e volta extra).
  - *Chat:* só a mensagem nova/alterada entra no DOM (a lista não é refeita); o envio aparece na hora e é confirmado
    depois; conversas ficam em cache (inclusive após queda de conexão), são adiantadas ao passar o mouse e as longas
    são aparadas ao sair.
  - *Servidor:* canais, DMs, último acesso e ponto de leitura ficam em memória; a contagem de não lidas usa uma
    consulta indexada por conversa e é pulada quando não há nada novo.
  - *Chamadas:* a qualidade do vídeo enviado se adapta ao tamanho da sala (até 2 outras pessoas: 720p/900 kbps;
    até 4: 480p/500 kbps; mais: 360p/300 kbps; tela limitada a 1080p), o microfone é pedido em paralelo com a
    entrada e o filtro de ruído entra em seguida. Se a conexão com o servidor cair (rede ou deploy), a chamada
    volta sozinha para a mesma sala mantendo microfone, câmera e tela.
- A malha P2P funciona bem com **até ~8 pessoas por sala** (limite configurável em `MAX_PEERS_PER_ROOM`). Para salas maiores, veja "Próximos passos".

## Rodando localmente

Requer Node.js 18+ e MySQL 8+ (ou MariaDB 10.6+) com um banco vazio:

```sql
CREATE DATABASE uvoz CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
```

```bash
npm install
```

```bash
cp .env.example .env
```

Ajuste o `.env` (banco e `ACCESS_CODE`) e rode:

```bash
npm start
```

Acesse http://localhost:3000, clique em **Criar conta** e use o código de acesso. Para testar DMs e chamadas, crie duas contas em janelas anônimas diferentes.

## Variáveis de ambiente

| Variável | Padrão | Descrição |
|---|---|---|
| `PORT` | `3000` | Porta HTTP |
| `HOST` | `0.0.0.0` | Interface de escuta (`127.0.0.1` atrás do Nginx) |
| `DB_HOST` / `DB_PORT` | `127.0.0.1` / `3306` | Servidor MySQL |
| `DB_DATABASE` / `DB_USERNAME` / `DB_PASSWORD` | `uvoz` / `uvoz` / vazio | Banco e credenciais (ou `DATABASE_URL`) |
| `ACCESS_CODE` | vazio | Código exigido para **criar conta**. **Defina em produção.** |
| `SESSION_TTL_DAYS` | `30` | Validade do login |
| `MAX_PEERS_PER_ROOM` | `8` | Máximo de pessoas por sala de voz |
| `ICE_SERVERS` | STUN do Google | Lista JSON de servidores STUN/TURN |
| `TURN_SECRET` | vazio | Segredo do coturn (`static-auth-secret`); ativa credenciais TURN temporárias |
| `TURN_URLS` | vazio | URLs do TURN separadas por vírgula |
| `TURN_TTL_SECONDS` | `43200` | Validade das credenciais TURN (12 h) |
| `DATA_FILE` | `./data/db.json` | Arquivo da versão antiga, importado uma única vez se existir |
| `UPLOAD_DIR` | `./data/uploads` | Pasta local para leitura de anexos legados |
| `PASSWORD_RESET_MASTER_CODE` | vazio | Código privado da administração para gerar links de redefinição de senha na tela de login. Não compartilhe com os usuários |
| `PASSWORD_RESET_SELF_SERVICE` | ligado | Redefinição automática na tela de login (pede o `ACCESS_CODE`, se houver). Use `0` para desligar e deixar só os links do administrador |
| `PUBLIC_URL` | `https://uvoz.on-forge.com` | Endereço usado nos links gerados por `scripts/reset-link.js` |
| `SUPPORT_HOURS` | vazio | Horário do suporte a clientes: dias (1 = segunda a 7 = domingo) e horas, como `1-5 09:00-18:00`. Vazio = sempre aberto |
| `SUPPORT_TIMEZONE` | `America/Sao_Paulo` | Fuso horário de `SUPPORT_HOURS` |
| `SUPPORT_TOPICS` | `Saques,Vendas e cobranças,Minha conta,Outro assunto` | Atalhos de assunto na primeira conversa do widget, separados por vírgula (até 6). Vazio = sem atalhos |
| `SUPPORT_TEAM_NAME` | `Suporte Unicopag` | Nome da equipe mostrado ao cliente nos avisos de resposta |
| `LEADS_HOURS` | igual a `SUPPORT_HOURS` | Horário de atendimento dos leads do site, no mesmo formato. Vazio = sempre aberto |
| `LEADS_TEAM_NAME` | `Equipe Unicopag` | Nome da equipe no chat do site |
| `RECORDING_RETENTION_DAYS` | `30` | Dias que as gravações **de áudio** ficam guardadas; depois são apagadas sozinhas. `0` = até alguém excluir |
| `RECORDING_VIDEO_RETENTION_DAYS` | `7` | Dias que as gravações **de vídeo** ficam guardadas (no R2 ou no banco). `0` = até alguém excluir |
| `R2_ENDPOINT` / `R2_BUCKET` | vazio | Cloudflare R2 para os vídeos das gravações: endpoint S3 (`https://<conta>.r2.cloudflarestorage.com`) e bucket. Sem R2, os vídeos ficam no MySQL |
| `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | vazio | Chave de API do R2 com leitura e escrita **só nesse bucket** |
| `R2_PREFIX` | `uvoz/gravacoes` | Pasta dos vídeos dentro do bucket |
| `RECORDING_MAX_MINUTES` | `240` | Duração máxima de uma gravação; ao chegar nela, a gravação é encerrada e salva |

Veja `.env.example`.

Mensagens em canais de texto e DMs aceitam até cinco imagens e arquivos como `.pdf`, `.doc`, `.xlsx`,
`.ppt` e `.txt`, além dos formatos de anexos já suportados. O limite total é de 10 MB por mensagem.
Fotos de perfil aceitam PNG e JPEG de até 10 MB; o usuário pode ajustar um recorte quadrado antes de
salvar. As fotos e os anexos são armazenados no MySQL e incluídos nos backups do banco. Anexos
enviados ficam disponíveis aos participantes da conversa por 30 dias a partir do envio; depois
desse prazo, o sistema remove os dados e deixa de exibi-los. Anexos legados que ainda existirem em
`UPLOAD_DIR` são migrados para o banco quando forem carregados; fotos antigas em
`UPLOAD_DIR/avatars` também são migradas ao carregar. Arquivos e fotos são exibidos somente para
usuários autenticados. Em instalações atrás do Nginx, permita requisições de pelo menos 10 MB
(`client_max_body_size 10m;`).

## Colocando em produção

1. **HTTPS é obrigatório.** Navegadores só liberam câmera, microfone e tela em `https://` (ou `localhost`). Use um proxy com certificado (Nginx + Let's Encrypt, Caddy, Cloudflare, etc.) e garanta que ele repasse WebSocket.
2. **Docker:**
   ```bash
   cp .env.example .env
   ```
   ```bash
   docker compose up -d --build
   ```
3. **Servidor TURN (recomendado).** Sem TURN, chamadas podem falhar em redes corporativas, 4G ou Wi-Fi com firewall.
   O script `deploy/coturn/install.sh` instala o [coturn](https://github.com/coturn/coturn) já protegido (não encaminha tráfego
   para a rede interna nem para a própria máquina). Libere no firewall `3478` (UDP e TCP) e `49160–49400` (UDP) e configure no `.env`:
   ```
   TURN_SECRET=o-mesmo-segredo-do-coturn
   TURN_URLS=turn:IP_DO_SERVIDOR:3478?transport=udp,turn:IP_DO_SERVIDOR:3478?transport=tcp
   ```
   O UVoz gera para cada pessoa uma credencial TURN que expira (padrão: 12 h), então nenhuma senha fixa vai para o navegador.
4. Rode **uma única instância** do servidor (o estado de presença fica em memória). Ele precisa de um processo Node contínuo com WebSocket — ou seja, VPS/Docker, Render, Railway, Fly.io etc. Hospedagens serverless (ex.: funções da Vercel) não servem para este servidor.

## Deploy na Laravel Forge (produção atual)

O UVoz está publicado em **https://uvoz.on-forge.com**, no servidor `ms-subscription` da organização UnicoPag:

| Item | Configuração |
|---|---|
| Site | `uvoz.on-forge.com` (tipo "other", deploy sem downtime, HTTPS automático) |
| Repositório | `matheusmacedo-create/uvoz`, branch `claude/quirky-mccarthy-8qfrk9` |
| Processo em segundo plano | `/usr/bin/node server.js --uvoz-server` em `/home/forge/uvoz.on-forge.com/current` (usuário `forge`) |
| Porta interna | `3077` em `127.0.0.1` (o Nginx faz o proxy, com WebSocket) |
| Banco | MySQL do próprio servidor: banco `uvoz`, usuário `uvoz` (só com acesso a esse banco) |
| `.env` | `PORT`, `HOST`, `DB_*`, `ACCESS_CODE`, `MAX_PEERS_PER_ROOM`, `DATA_FILE`, `TURN_SECRET`, `TURN_URLS`, editados no painel do site |
| TURN | coturn (serviço `coturn`) em `137.184.48.168:3478` UDP/TCP, relay `49160–49400/udp`; config em `/etc/turnserver.conf` |
| Firewall | regras "TURN UVoz" (3478) e "TURN relay UVoz" (49160:49400) no painel da Forge |

O TURN usa o IP próprio da máquina (`137.184.48.168`), e não `uvoz.on-forge.com`, porque esse domínio passa pela
Cloudflare. O `TURN_SECRET` do `.env` precisa ser igual ao `static-auth-secret` do `/etc/turnserver.conf`; para trocar,
rode `deploy/coturn/install.sh` de novo (receita da Forge como root) com o segredo novo e atualize o `.env`.

O script de deploy roda `npm ci --omit=dev`, ativa o release e encerra o processo com
`pkill -u forge -f "uvoz-serve[r]"`; o supervisor da Forge sobe de novo já com o código novo
(o `[r]` impede que o padrão case com o próprio script de deploy). As tabelas novas, quando houver,
são criadas automaticamente quando o processo sobe.

Para publicar uma alteração: faça push na branch e clique em **Deploy Now** no site na Forge
(o deploy automático no push precisa que a Forge tenha permissão de webhook no repositório).

### Backup dos bancos

Todos os bancos MySQL do `ms-subscription` (não só o do UVoz) são copiados todo dia para o Cloudflare R2
pelo script `deploy/backup/mysql-backup-r2.sh`. O backup nativo da Forge exige o plano Business, então ele roda
como tarefa agendada comum:

| Item | Configuração |
|---|---|
| Script | `/usr/local/bin/mysql-backup-r2` (cópia de `deploy/backup/mysql-backup-r2.sh`) |
| Configuração | `/etc/mysql-backup-r2.env` (só root): bucket, endpoint e chaves do R2, `R2_PREFIX=ms-subscription`, `RETENTION_DAYS=14`, `HEARTBEAT_URL` |
| Agendamento | tarefa "Backup MySQL -> R2" no servidor, como `root`, `0 6 * * *` (03:00 de Brasília) |
| Destino | `<bucket>/ms-subscription/AAAA-MM-DD_HHMM/<banco>.sql.gz` + `_usuarios-e-permissoes.sql.gz` |
| Retenção | 14 dias, só apagada depois que o backup do dia foi enviado e conferido |
| Alerta | heartbeat "Backup MySQL -> R2 (ms-subscription)" no site do UVoz: a Forge avisa por e-mail se o backup não terminar até 07:00 UTC |
| Log | `/var/log/mysql-backup-r2.log` (rotação mensal) e "View output" da tarefa na Forge |

Bancos novos entram sozinhos (o script lista todos os bancos do MySQL a cada execução). Para rodar na hora,
use uma receita da Forge como `root` com `mysql-backup-r2`.

Para restaurar um banco (receita como `root`; troque a pasta e o banco):

```bash
set -a; . /etc/mysql-backup-r2.env; set +a
```

```bash
AWS_ACCESS_KEY_ID=$R2_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY=$R2_SECRET_ACCESS_KEY AWS_DEFAULT_REGION=auto AWS_RESPONSE_CHECKSUM_VALIDATION=when_required \
  aws --endpoint-url "$R2_ENDPOINT" s3 cp "s3://$R2_BUCKET/ms-subscription/2026-11-10_1208/uvoz.sql.gz" /tmp/
```

```bash
zcat /tmp/uvoz.sql.gz | mysql
```

O dump traz `CREATE DATABASE IF NOT EXISTS` e recria as tabelas daquele banco; para restaurar com outro nome sem
mexer no original, troque o nome com ``sed 's/`uvoz`/`uvoz_restaurado`/g'`` antes do `mysql`.

### Administração

Rode na aba **Commands** do site na Forge (diretório `current`):

**Alguém esqueceu a senha?** Na tela de login, a pessoa clica em **Esqueci minha senha**, digita o nome (ou usuário,
ou email), a senha nova e o código de acesso da empresa, e já entra; as sessões antigas são encerradas e cada troca
fica no log do servidor (`senha redefinida na tela de login`). Quem conhece o código de acesso consegue trocar a senha
de qualquer conta: para fechar isso, defina `PASSWORD_RESET_SELF_SERVICE=0` e use links de uso único (valem 24 horas),
gerados no servidor:

```bash
node scripts/reset-link.js usuario
```

Para definir a senha diretamente:

```bash
node scripts/reset-password.js usuario NovaSenha123
```

```bash
node scripts/delete-user.js usuario
```

`reset-password` troca a senha e encerra as sessões da pessoa. `delete-user` remove a conta (as mensagens ficam
como "Usuário removido"; acrescente `--apagar-mensagens` para apagá-las) — reinicie o processo `uvoz` depois.

## App para Windows e app instalável

**Instalar pelo navegador (PWA):** no Chrome ou Edge, abra o UVoz e clique no ícone de instalar na barra de
endereço (ou menu → "Instalar UVoz"). Ele ganha ícone, janela própria e contador de não lidas no ícone. No celular:
menu → "Adicionar à tela inicial". Não precisa de instalador nem de atualização.

**App para Windows (Electron, pasta `desktop/`):** é uma janela que carrega o UVoz publicado — por isso toda
melhoria do site chega sem reinstalar — e acrescenta:

- ícone na bandeja (fechar a janela mantém o app aberto; "Sair" no menu da bandeja encerra);
- opção "Iniciar com o Windows" no menu da bandeja;
- atalho global `Ctrl+Shift+M` para ligar/desligar o microfone, mesmo com a janela minimizada;
- selo vermelho no ícone da barra de tarefas e piscar quando chegam não lidas;
- seletor próprio de tela/janela para compartilhar, com opção de enviar o som do computador;
- links externos abrem no navegador padrão; só o endereço do UVoz pode usar microfone, câmera e tela.

O instalador é gerado pelo GitHub Actions (workflow **App Windows (instalador)**): a cada mudança em `desktop/`, ou
em Actions → Run workflow, o `UVoz-Setup-<versão>.exe` fica em **Artifacts** da execução. Criar uma tag
`desktop-v1.0.0` anexa o instalador a uma Release. Para apontar o app para outro endereço, defina `UVOZ_URL`.

Sem certificado de assinatura de código, o Windows mostra o aviso do SmartScreen na instalação
("Mais informações" → "Executar assim mesmo"). O app não se atualiza sozinho: só é preciso reinstalar quando o
próprio invólucro (`desktop/`) mudar.

Para rodar em desenvolvimento:

```bash
cd desktop && npm install && npm start
```

## Gravação das chamadas

Numa sala de voz há dois botões, para gravar a chamada e mandar para a IA depois (resumo, ata, transcrição):

- **Gravar áudio**: um único áudio com o microfone de quem grava e tudo o que ele ouve na chamada — as vozes dos
  outros e o som das telas compartilhadas. O microfone entra já com a supressão de ruído, então o áudio chega
  limpo para a IA.
- **Gravar vídeo**: a chamada como aparece na tela (câmeras, telas compartilhadas, nome de cada um, foto de quem
  está sem câmera e contorno verde em quem fala), em 1280×720 a 15 quadros por segundo, com o mesmo áudio. Com
  tela compartilhada, ela fica grande e as pessoas numa coluna ao lado. Exige mais do computador de quem grava.
- **Aviso para todos**: enquanto grava, a sala mostra "Gravando áudio" ou "Gravando vídeo" com o tempo e quem
  gravou, a sala ganha o selo **REC** na lista e quem entra é avisado. **Qualquer pessoa na sala pode parar** a
  gravação (botão vermelho **Gravando**). Abas abertas com uma versão do UVoz anterior à gravação recebem um aviso para recarregar a página.
- **Quem acessa**: só quem estava na sala em algum momento da gravação. Em **Gravações** (botão no topo de
  qualquer sala) cada um vê as suas: **Ouvir**/**Assistir**, **Baixar áudio**/**Baixar vídeo** e **Quem falou
  (.txt)**. Só quem gravou pode excluir. A reprodução e o download saem direto do servidor, aos poucos (dá para
  avançar o vídeo sem baixar tudo), por links que valem 12 horas só para quem abriu a lista.
- **Quem falou (.txt)**: participantes e a lista de trechos com quem estava falando em cada um (vinda do detector
  de fala da chamada). Envie esse texto junto do áudio para a IA saber de quem é cada voz.
- **Formato**: WebM, com a duração gravada no cabeçalho. Áudio: Opus mono a 32 kbps (cerca de 15 MB por hora).
  Vídeo: VP8 a ~800 kbps com o mesmo áudio (cerca de 400 MB por hora). É aceito diretamente por serviços de
  transcrição como o Whisper; se algum serviço pedir MP3 ou MP4, converta com
  `ffmpeg -i gravacao.webm gravacao.mp3` (ou `gravacao.mp4`). No Safari, o áudio sai em `.m4a`.
- **Como é salvo**: o navegador de quem grava envia um pedaço a cada 10 segundos para o servidor.
  - *Áudio*: fica no MySQL (tabelas `recordings`, `recording_chunks` e `recording_participants`), que é leve e
    entra nos backups.
  - *Vídeo*: vai para o **Cloudflare R2** (`R2_*` no `.env`). Os pedaços passam pelo MySQL e, a cada 8 MB, sobem
    para o R2 como uma parte de um envio em partes e saem do banco; no fim, o R2 junta tudo em
    `uvoz/gravacoes/AAAA/MM/<id>.webm`. Ouvir, assistir e baixar saem direto do R2, por um link que vale 1 hora.
    Sem R2 configurado, o vídeo fica no MySQL como o áudio (e pesa no banco e nos backups). Uma queda de rede ou um deploy no meio da chamada não interrompe a gravação: o navegador
  reenvia o que faltou e retoma sozinho ao reconectar. Se a aba for fechada sem parar, perde-se no máximo o último
  pedaço e o servidor encerra a gravação sozinho em até 4 minutos.
- **Limites**: uma gravação por sala, até `RECORDING_MAX_MINUTES` (padrão: 4 horas) e no máximo 400 MB (áudio) ou
  3 GB (vídeo); ao chegar no limite, a gravação é encerrada e salva.
- **Apagadas sozinhas**: áudios depois de `RECORDING_RETENTION_DAYS` (padrão: 30 dias) e vídeos depois de
  `RECORDING_VIDEO_RETENTION_DAYS` (padrão: 7 dias), do banco e do R2. A lista mostra a data em que cada uma será
  apagada; baixe antes o que precisar guardar.

### Vídeos no Cloudflare R2

1. No painel da Cloudflare (a conta que já tem o R2 dos backups): **R2 → Create bucket**, por exemplo
   `uvoz-gravacoes`.
2. **R2 → Manage API tokens → Create API token**: permissão **Object Read & Write**, aplicada **só ao bucket
   `uvoz-gravacoes`** (não reaproveite a chave dos backups: ela dá acesso aos dumps de todos os bancos). Guarde o
   Access Key ID, o Secret Access Key e o endpoint S3 (`https://<conta>.r2.cloudflarestorage.com`).
3. Na Forge, em **Environment** do site, acrescente e salve:
   ```
   R2_ENDPOINT=https://<conta>.r2.cloudflarestorage.com
   R2_BUCKET=uvoz-gravacoes
   R2_ACCESS_KEY_ID=...
   R2_SECRET_ACCESS_KEY=...
   ```
4. **Deploy Now** (o processo precisa reiniciar para ler o `.env`). No log do processo aparece
   `gravações: vídeos no R2 (bucket uvoz-gravacoes)`.

Opcional, como segurança extra: em **R2 → uvoz-gravacoes → Settings → Object lifecycle rules**, uma regra que
apaga objetos com o prefixo `uvoz/gravacoes/` depois de alguns dias a mais que `RECORDING_VIDEO_RETENTION_DAYS`
(o UVoz já apaga sozinho; a regra só cobre o caso de algo ficar para trás).

## Suporte a clientes (widget)

Um chat de suporte, no visual do painel da Unicopag, que se instala nas aplicações da empresa. O cliente logado
escreve pelo widget e a conversa aparece na seção **Atendimento** do UVoz.

- **Toda a equipe vê a fila**: quem atende, os clientes em atendimento e os já atendidos (em cinza, com o número
  de atendimentos concluídos). **Só quem atende abre as conversas**; os demais não recebem e-mail nem
  identificador dos clientes.
- **Prévia ao passar o mouse**: em qualquer conversa das filas (Atendimento e Leads), toda a equipe vê as últimas
  mensagens em um balão, sem abrir nem responder. A prévia traz só o texto: sem dados de contato nem arquivos.
- **Transferir** (no topo da conversa) passa o atendimento para qualquer pessoa da equipe. Quem recebe é avisado
  e passa a abrir e responder aquela conversa, mesmo sem atender a fila; o nome dela aparece ao lado do cliente.
  **Assumir** traz a conversa de volta para quem atende a fila.
- Cada cliente tem **uma conversa**. **Resolver** encerra o atendimento (o cliente vê "Atendimento encerrado");
  a próxima mensagem dele, ou uma resposta da equipe, reabre a mesma conversa com o histórico inteiro.
- O cliente vê só o primeiro nome de quem respondeu. Não lidas, notificações e anexos funcionam como nas DMs.
- Mensagens enviadas a clientes não podem ser editadas nem apagadas.
- O widget mostra "Online agora" quando há atendente conectado dentro do horário. Fora do horário, mostra o
  horário de atendimento e responde à primeira mensagem com um aviso automático (no máximo um a cada 6 horas).
- Anexos de clientes: PNG, JPEG, GIF, WebP, PDF, TXT, CSV e documentos do Word e Excel, com o conteúdo conferido
  contra a extensão. Como os demais anexos, ficam disponíveis por 30 dias.
- Clientes conectam em um namespace próprio do Socket.io (`/widget`) e não recebem nada do UVoz interno.

### Como ativar

1. Defina quem atende e reinicie o processo do UVoz:
   ```bash
   node scripts/support-agent.js kay
   ```
   Para alguém poder **apagar mensagens escritas por clientes e leads** (ofensas, dados enviados por engano),
   dê a permissão individual — ela vale mesmo para quem não atende a fila: um clique na conversa abre um painel
   com o botão **Apagar** em cada mensagem do cliente (fecha com Esc ou clicando fora):
   ```bash
   node scripts/support-agent.js matheus.macedo --apagar            # concede
   node scripts/support-agent.js matheus.macedo --apagar --remover  # retira
   ```
   A mensagem some também no widget do cliente e a exclusão fica registrada no log do servidor.
2. Cadastre a aplicação e guarde o segredo que o comando mostra (ele fica só no servidor da aplicação):
   ```bash
   node scripts/support-app.js unicopag "Unicopag"
   ```
3. Opcional: ajuste o horário e os atalhos de assunto no `.env` (veja as variáveis `SUPPORT_*` abaixo).
4. Na aplicação, a cada página carregada com a conta logada, gere o token do cliente no servidor e inclua o script:
   ```html
   <script src="https://uvoz.on-forge.com/widget/loader.js" data-app="unicopag" data-token="TOKEN_DO_CLIENTE" async></script>
   ```
   Em aplicações de página única, carregue o script sem os atributos `data-` e use
   `UVozWidget.boot({ app, token, getToken })` ao entrar e `UVozWidget.shutdown()` ao sair da conta. `getToken` é
   uma função que busca um token novo quando o atual expira. As demais opções (`side`, `offsetX`, `offsetY`,
   `launcher`) estão documentadas em `public/widget/loader.js`.

### Token do cliente

É um JWT assinado com HS256 usando o segredo da aplicação. Qualquer biblioteca de JWT serve. Campos:

| Campo | Obrigatório | Conteúdo |
|---|---|---|
| `sub` | sim | Identificador estável da conta na aplicação (até 128 caracteres) |
| `name` | sim | Nome exibido para a equipe |
| `email` | não | Email da conta |
| `exp` | sim | Validade, em segundos; no máximo 24 horas à frente (recomendado: 1 hora) |

Exemplo em Node.js, sem dependências:

```js
const crypto = require('crypto');
function tokenDoCliente(conta, segredo) {
  const parte = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const corpo = `${parte({ alg: 'HS256', typ: 'JWT' })}.${parte({
    sub: String(conta.id), name: conta.nome, email: conta.email,
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}`;
  return `${corpo}.${crypto.createHmac('sha256', segredo).update(corpo).digest('base64url')}`;
}
```

O token deve ser gerado sempre no servidor: quem tem o segredo consegue se passar por qualquer cliente.
Para trocar o segredo: `node scripts/support-app.js unicopag --novo-segredo`.

### Testando

`/widget/demo.html` mostra o widget com um servidor simulado. Para testar de verdade, gere um token e abra a
mesma página com ele:

```bash
node scripts/support-token.js unicopag conta-teste "Cliente de Teste"
```

Depois abra `/widget/demo.html?app=unicopag&token=TOKEN` e, em outra janela, o UVoz com a conta de quem atende.

## Leads do site

O mesmo chat, instalado na página principal da Unicopag. Quem visita o site não tem conta: ao abrir o chat,
informa **nome, WhatsApp, e-mail (opcional) e a primeira mensagem**, e a conversa aparece na seção **Leads** do UVoz.

- **Divisão entre quem atende**: cada lead novo vai para uma pessoa, alternando entre quem atende leads e dando
  preferência a quem está online. O nome da responsável aparece ao lado do lead. Todas as que atendem leads veem e
  podem responder qualquer conversa; **Assumir** passa o lead para quem clicou.
- **Dados do lead**: o início da conversa mostra WhatsApp, e-mail e a página em que a pessoa estava (com os
  parâmetros de campanha da URL). O botão **WhatsApp** abre a conversa com o número informado.
- Como no suporte, toda a equipe vê a fila (nome do lead e responsável), mas só quem atende leads abre as
  conversas e recebe os dados de contato. **Resolver** encerra; se a pessoa voltar a escrever, a conversa reabre.
- O visitante que volta ao site no mesmo navegador encontra a conversa e as respostas (a chave dele fica no
  `localStorage` do site). Visitantes não enviam arquivos; quem atende pode enviar.
- Proteções do formulário público: no máximo 8 novos contatos por hora por endereço IP e 20 mensagens por minuto
  por conversa.

### Como ativar

1. Defina quem atende os leads e reinicie o processo do UVoz:
   ```bash
   node scripts/support-agent.js nath --leads
   ```
   ```bash
   node scripts/support-agent.js kay --leads
   ```
2. Cole no HTML da página principal, antes de `</body>`:
   ```html
   <script src="https://uvoz.on-forge.com/widget/loader.js" data-app="site" data-launcher="red" async></script>
   ```

O site `site` ("Site Unicopag") já vem cadastrado. `data-launcher="red"` deixa o botão vermelho (sem ele, fica claro);
`data-side="left"`, `data-offset-x` e `data-offset-y` mudam a posição. Para abrir o chat a partir de um botão da
própria página, use `UVozWidget.open()`.

Para outro site ou landing page aparecer com nome próprio na fila, cadastre-o e use o `data-app` que o comando mostra:

```bash
node scripts/support-app.js lp-black-friday "LP Black Friday" --leads
```

Se o site tiver uma política de segurança de conteúdo (CSP), libere `https://uvoz.on-forge.com` em `script-src` e
`frame-src`.

### Testando

`/widget/demo.html?demo=lead` mostra o formulário com um servidor simulado. `/widget/demo.html?app=site` usa o
servidor de verdade: a conversa aparece na seção Leads de quem atende.

## Estrutura

```
server.js          Servidor: Express (API de contas) + Socket.io (chat, DMs, menções, presença, sinalização)
lib/db.js          Conexão MySQL e migrações do esquema
lib/auth.js        Senhas (scrypt), sessões e limite de tentativas
lib/store.js       Consultas: usuários, canais, mensagens, DMs, menções, não lidas
lib/support.js     Suporte e leads: token do cliente, chave do visitante, horário, aplicações, contatos e conversas
lib/recordings.js  Gravações das salas (áudio e vídeo): pedaços do arquivo, participantes, linha do tempo de quem falou e duração do WebM
lib/r2.js          Cliente mínimo do Cloudflare R2 (S3 com assinatura SigV4): envio em partes, links temporários, exclusão
lib/env.js         Leitura do .env
scripts/           Administração (redefinir senha, remover conta, quem atende suporte e leads, aplicações e sites)
deploy/coturn/     Instalação do servidor TURN
deploy/backup/     Backup diário dos bancos MySQL para o R2
public/index.html  Interface
public/styles.css  Tema escuro estilo Discord
public/app.js      Interface: login, canais, DMs, menções, chat, palco de vídeo
public/manifest.webmanifest, public/icons/   App instalável (PWA)
public/widget/     Widget de suporte e do site: loader.js (instalador), frame.html + widget.css + widget.js (chat), página de teste
desktop/           App para Windows (Electron): janela, bandeja, atalho global, seletor de tela
public/rtc.js      WebRTC: conexões P2P (perfect negotiation), recuperação automática, supressão de ruído, detector de fala, gravação
```

## Próximos passos sugeridos

- **Login corporativo** (Google Workspace / Microsoft 365) no lugar do código de acesso compartilhado.
- **Permissões por cargo** (quem pode criar/apagar canais, moderar mensagens).
- **SFU (LiveKit ou mediasoup)** para salas com dezenas de pessoas e gravação de reuniões.
- Reações e respostas em thread.
- Chamada de voz/vídeo direto de uma DM.
- Seleção de microfone/câmera.
- App desktop (Electron/Tauri) com atalho global de "apertar para falar".
