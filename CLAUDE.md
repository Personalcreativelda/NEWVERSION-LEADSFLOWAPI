# LeadsFlow — guia do projeto

CRM/automação de vendas (leads, inbox multicanal, campanhas, funil, assistentes IA).
Um repositório com duas partes:

- **Web / app Android** — raiz: React 18 + Vite + Tailwind v4 (+ algum MUI), empacotado
  para Android com Capacitor 7 (`android/`). Produção web: `https://app.leadsflowapi.com`.
- **API** — `api/`: Express + PostgreSQL + MinIO + Socket.IO. Produção: `https://api.leadsflowapi.com`.
- Deploy: Coolify a partir do `docker-compose.yml` (serviços `api` e `dashboard`). O
  utilizador faz o deploy à mão depois do push — o push não publica nada sozinho.

Textos da interface e comentários de código em **português (PT)**.

## Comandos

```bash
npm run dev                 # web em localhost:3200 (a 3200 pode estar ocupada por um "vite preview" antigo — usar --port 3300)
npx tsc --noEmit -p .       # tipos do front (0 erros)
cd api && npx tsc --noEmit -p .   # tipos da API (0 erros)
npm run build               # dist/ da web (modo normal)
npm run android:sync        # build modo android + cap sync — SEMPRE a partir da raiz
npm run release:mobile -- --notes "..."   # atualização ao vivo para os telemóveis
```

Depois de `android:sync` o `dist/` fica em modo android: correr `npm run build` a seguir.

### APK (Windows)

Gradle 9.1 + AGP 8.13 com o JBR do Android Studio (Java 25). Precisa de TEMP curto e do
tmpdir de unix sockets, senão falha com erro de loopback:

```bash
cd android && export JAVA_HOME="/c/Program Files/Android/Android Studio/jbr" ANDROID_HOME="$LOCALAPPDATA/Android/Sdk" TEMP='C:\tmp' TMP='C:\tmp' JAVA_TOOL_OPTIONS='-Djdk.net.unixdomain.tmpdir=C:\tmp -Djava.io.tmpdir=C:\tmp' && ./gradlew assembleDebug --no-daemon --console=plain -q
```

Duas variantes (`productFlavors`): `assembleDirectDebug` → `android/app/build/outputs/apk/direct/debug/app-direct-debug.apk`
(APK distribuído à mão; copiar para o Ambiente de Trabalho como `LeadsFlow.apk`) e `bundlePlayRelease` →
`android/app/build/outputs/bundle/playRelease/app-play-release.aab` (Google Play, assinado com a chave de
upload `~/.leadsflow-keys/leadsflow-upload.jks` via `android/keystore.properties`, ambos fora do git).
A `play` não tem `REQUEST_INSTALL_PACKAGES` (src/play/AndroidManifest.xml) e `BuildConfig.SELF_UPDATE=false`:
atualiza-se pela loja. Passos e textos da Play Store em `docs/play-store.md`. targetSdk 36.
Há um emulador `Medium_Phone_API_37.0`.

## Atualizações ao vivo (Capgo auto-hospedado)

- `src/live-update.ts` (app) + `api/src/routes/version.routes.ts` (`/api/version/mobile*`).
- Só código web. Mudanças nativas (plugin novo, `MainActivity`, ícones, permissões) exigem
  APK novo: subir `versionCode` em `android/app/build.gradle` (os pacotes exigem ≥ esse versionCode).
- O pacote entra quando o app vai para segundo plano/reabre (2.ª abertura). A versão em uso
  aparece no fundo do menu do telemóvel. APKs anteriores ao 1.1 não recebem atualizações.
- Chave `MOBILE_RELEASE_KEY` em `.env.release.local` (git-ignored) e no Coolify (API).
- Publicar com `--notes` envia push (sino + telemóvel) a quem tem o app; as novidades ficam em
  Definições → Sobre o app (`pages/AboutPage.tsx`), com "Atualizar agora" (aplica já, sem 2.ª abertura).
  Já não há aviso de versão ao entrar no app.
- APK novo sem loja: subir versionCode/versionName, `android:sync`, gerar o APK e
  `npm run release:apk -- --notes "..."` (`scripts/release-apk.mjs` → `/api/version/apk/*`). O app
  descarrega-o e abre o instalador (`AppUpdaterPlugin.java`, desde o versionCode 6; antes disso o
  botão descarrega pelo browser). Só instala por cima se for assinado com a MESMA chave:
  hoje `~/.android/debug.keystore` deste computador — guardar cópia; perdê-la obriga a desinstalar.

## Ligar canais

- Segredos dos canais (tokens, palavras-passe) cifrados com AES-256-GCM (`CHANNEL_SECRETS_KEY`,
  `api/src/utils/secret-box.ts`); o `query()` decifra as colunas `credentials`. Nenhuma resposta da
  API leva segredos (`middleware/redact-credentials` → `has_*`). Editar sem token mantém o guardado.
  Não mudar a `CHANNEL_SECRETS_KEY` depois de definida (os tokens cifrados deixam de ser lidos).
- O estado `active` só é dado depois de o fornecedor confirmar (`services/channel-validation.service.ts`).
- Facebook/Instagram: login da Meta (`/api/oauth/meta/*`, `components/inbox/channels/MetaConnect.tsx`).
  No app volta por `com.leadsflowapi.app://oauth/meta`. Sem `META_APP_ID`/`META_APP_SECRET` usa o formulário manual.
- Webhooks da Meta de canais ligados pelo login têm de vir assinados com `META_APP_SECRET`.
- Rotas `/debug` e `/test` dos webhooks só para administradores (`requireAdmin`).
- WhatsApp oficial (Embedded Signup): o app abre o diálogo do Facebook diretamente (sem página
  intermédia com o endereço da API); volta ao mesmo `/api/oauth/meta/callback` (state com `k: 'wa'`)
  e a WABA vem do `debug_token` (granular_scopes). `META_WA_SIGNUP_PAGE=true` repõe a página com o SDK.
- Nada de mostrar endereços da API ao utilizador: Custom Tabs só para logins de terceiros
  (`openBrowser()` em `native.ts`, barra da cor do app); imagens das conversas em `ImageViewer`
  e anexos com `saveRemoteFile()` (Transferências), não numa aba do browser.
- WhatsApp Coexistence (número que continua na app WhatsApp Business): opção "WhatsApp Business (app no
  telemóvel)" → `/api/oauth/whatsapp/start { coexistence: true }` → diálogo com `featureType:
  'whatsapp_business_app_onboarding'` (state com `c: 1`). Número com `is_on_biz_app` NÃO leva `/register`;
  fica `credentials.is_on_biz_app = true` e `whatsapp-coexistence.service.ts` pede `smb_app_data` (contactos e
  depois histórico, uma vez cada, até 24 h). Webhooks `history`/`smb_app_state_sync`/`smb_message_echoes`/
  `account_update` (PARTNER_REMOVED) em fila por número; histórico não conta como não lido nem chama a IA.
  Eco (resposta pela app) pausa a IA nessa conversa `HUMAN_ECHO_PAUSE_MIN` (60) min. Limite: 20 mensagens/s.
- WhatsApp oficial — janela de 24 horas e estados (`whatsapp-window.service.ts`, `cloud-status.service.ts`):
  a janela abre/reabre com cada mensagem do cliente (`direction = 'in'` da conversa = contacto + número) e NÃO com
  modelos. Fora dela a inbox (texto, áudio, autocolantes) devolve 422 `WINDOW_CLOSED` e o painel mostra
  "Enviar modelo de mensagem" (`inbox-whatsapp.routes.ts`: janela, modelos aprovados, `send-template`). Campanhas
  sem modelo saltam o contacto (`skip_reason = 'window_closed'`). O 200 da Meta não é envio: a mensagem fica
  `pending` até o webhook `statuses` (sent < delivered < read; failed guarda `metadata.error` com código e texto
  em PT); estados que chegam antes da mensagem ficam em `wa_status_buffer` e são aplicados depois.
- WhatsApp oficial (canais `whatsapp_cloud`): Definições → WhatsApp Business
  (`settings/WhatsAppBusinessSettings.tsx`) gere conta, números (verificar/ativar/usar no canal),
  perfil e modelos (criar/apagar/estado). API em `/api/whatsapp-business/*`
  (`services/whatsapp-business.service.ts`); o token vai no cabeçalho, nunca no URL.

## Encontrar leads e comentários

- Encontrar leads (`pages/LeadFinderPage.tsx`, `/api/lead-finder`, `services/lead-finder.service.ts`): Google Places
  API (New) oficial com `GOOGLE_PLACES_API_KEY`. Cada página de 20 resultados conta para o limite mensal
  (`MONTHLY_SEARCHES` por plano, tabela `lead_searches`). Só se guarda o que a pessoa importa (termos da Google).
  Nada de scraping de Instagram/Facebook/LinkedIn nem de membros de grupos (risco para a aprovação da Meta).
- Comentários na caixa de entrada: cada comentário de uma página do Facebook entra sozinho como conversa
  (`remote_jid` = `comment:<quem comentou>`, mensagem com `metadata.comment_id`). Responder nessa conversa envia
  uma resposta privada ao último comentário sem resposta (`replyFromInbox`, só texto); a pessoa responde no
  Messenger, noutra conversa (PSID ≠ id do comentário). Funciona com as permissões já aprovadas
  (`META_FACEBOOK_COMMENTS`, ligado por omissão); ao arrancar, as páginas já ligadas são subscritas com `feed`.
- Respostas automáticas a comentários (API `/api/comment-automations`; a página `pages/CommentAutomationsPage.tsx` saiu do menu a pedido — os comentários entram sozinhos na caixa de entrada),
  `services/comment-automation.service.ts`): webhooks `comments` (Instagram) e `feed` (Facebook) → resposta
  privada (`recipient.comment_id`, uma por comentário, até 7 dias) + resposta pública opcional + lead
  (`custom_fields.social_id`). Instagram e respostas públicas só com `META_COMMENTS_ENABLED=true`
  (`utils/meta-comments.ts`), depois da revisão da Meta; canais antigos voltam a subscrever ao guardar uma regra.

## API pública e páginas públicas

- Tokens de API `lf_…` (Definições → Segurança) entram no `requireAuth` só nas rotas de
  `PUBLIC_ROUTES` (`api/src/services/api-token.service.ts`): leads (CRUD) e `POST /api/whatsapp/send`.
  Âmbito `read` = GET; 120 pedidos/min por token (429 + `Retry-After`); pedidos sem `Origin` com
  `Bearer lf_` passam o CORS. Rota nova na API pública → acrescentar lá E documentar em
  `src/app/components/public/ApiDocsPage.tsx`.
- Páginas públicas sem sessão (`src/standalone-app.tsx`, antes do App): `/privacidade` (`/privacy`),
  `/termos` (`/terms`), `/docs`. Instruções de eliminação de dados da Meta: `/privacidade#eliminacao-de-dados`.
  O `npm run build` gera também `dist/privacidade.html` etc. já desenhados (`scripts/prerender-public.mjs`
  + `src/public-pages-ssr.tsx`) para o verificador da Meta ler sem JavaScript; o `serve` (Dockerfile, sem
  `-s`) usa `public/serve.json`. Nessas regras o "resto vai para o app" é `!**/*.html` — `**` voltava a
  apanhar o `.html` e servia o app vazio. Empresa/morada num só sítio: `COMPANY` em `PublicPageShell.tsx`
  (tem de coincidir com a verificação da empresa na Meta).
- WhatsApp por código QR (Evolution): disponível para todas as contas na escolha de canal (depois da
  aprovação da Meta deixou de ser escondido; o interruptor da Administração foi retirado). O oficial aparece
  como "WhatsApp Business". Sem "API não oficial" nos textos. `POST /api/whatsapp/send` usa o oficial (Cloud API) quando existe.
- Estado real do WhatsApp por QR: `services/channel-health.service.ts` pergunta à Evolution a cada 5 min (e no
  `connection.update`; o "close" é confirmado 30 s depois) → `active`/`inactive` + aviso no sino. Sem resposta da
  Evolution não muda nada. `POST /channels/:id/sync` usa a mesma verificação (a lista de canais chama-a ao abrir).
  "Ligar de novo" abre o `WhatsAppConnect` com `editingChannel`: mesma instância, só um QR novo.
- Leituras (vistos): a Evolution v2 envia `messages.update` com `{ keyId, fromMe, status }` (a v1 `MESSAGES_UPDATE` com
  `key.id`). O estado só sobe (sent < delivered < read) e `campaigns.stats.delivered/read` é recontado das mensagens
  (`recountCampaignReads`). Quem viu cada campanha: `GET /campaigns/:id/recipients` → `CampaignRecipientsList`.
- SQL com nomes de coluna vindos do pedido: só identificadores `^[a-z][a-z0-9_]*$` (entre aspas)
  ou lista fechada — houve injeção pelo nome da chave em leads/campanhas/contactos.

## Sistema de design (usar sempre, não reinventar)

- Páginas: `PageHeader` + `PageAction` (`src/app/components/base/PageHeader.tsx`). Ação à
  direita do título também no telemóvel; no telemóvel o botão mostra só o ícone.
- Modais: `AppModal` (Radix, cabeçalho e botões fixos, só o corpo faz scroll) ou, para
  modais feitos à mão, `OverlayModal` (portal no body, folha no telemóvel, Esc/tocar fora/
  botão voltar). Nunca criar `fixed inset-0 z-50` novo à mão. O `DialogContent`/`AppModal` já
  traz o botão fechar: não desenhar outro X no cabeçalho (ficavam dois). Sem `w-[95vw]` nos
  modais (no telemóvel são folhas de largura total) e sem cores claras fixas (`bg-blue-50`…).
- Estados vazios: `EmptyState`.
- Tipografia (estilo app Claude): texto em Instrument Sans e títulos de página em Source Serif 4,
  ambas em `@fontsource-variable` (dentro do pacote — funcionam offline; nada de Google Fonts).
  Tokens `--font-sans`/`--font-serif` (globals.css). No telemóvel `text-sm` = 15px e `text-xs` = 13px.
  As fontes do app Claude (Anthropic Sans/Serif) são proprietárias: não usar.
- Pouco texto: listas de definições só com o título (e um valor curto, ex.: "Ativada"); nada de
  frases a explicar o óbvio, "Dica:", "Como funciona" ou subtítulos que repetem o título. Passos de
  configuração necessários ficam num `<details>` fechado. Nunca mostrar nomes internos
  (Evolution API, instância, n8n interno, MinIO, Supabase, OpenAI/Gemini) ao utilizador.
- Seleção/destaque sem contornos azuis grossos: `border` neutro (`border-foreground/25`).
- Botões com texto não levam ícone à esquerda: o `Button` (ui/button.tsx) tira-o sozinho
  (fica o spinner e ícones depois do texto, ex.: ▾). Em `<button>` feitos à mão, não pôr.
- Logótipos de canais/integrações: `h-7 w-7` dentro da caixa de 40px — `LogoBox` (`base/LogoBox.tsx`,
  marcas do `BrandIcon`, Gmail/Outlook/Yahoo do `MailProviderLogo`). Modal que configura ou envia por
  um canal mostra esse logótipo no cabeçalho (`AppModal logo={<LogoBox …/>}`), nunca um ícone genérico.
- Tamanhos únicos: botões com texto 40px (o `Button` ignora `h-*`/`py-*`/`text-*` avulsos;
  botões feitos à mão: `h-10`). Campos: regra global em globals.css ("Campos de texto") dá o
  mesmo fundo, contorno, cantos, altura mínima (40px) e foco a todos os input/select/textarea,
  incluindo os feitos à mão; campos embutidos usam `bg-transparent`/`border-0` ou `data-bare`.
- Fundo dos modais: Cancelar | ação principal lado a lado com a mesma largura no telemóvel,
  à direita no desktop (`DialogFooter`; feitos à mão: `flex gap-2 [&>*]:flex-1 sm:[&>*]:flex-none sm:justify-end`).
- Títulos e rótulos só com a primeira maiúscula ("Nova tarefa", não "Nova Tarefa").
- Ficheiros gerados (CSV, modelo, relatório): sempre `saveFile()` (`lib/saveFile.ts`). O WebView
  ignora `<a download>`; no app vai pelo plugin nativo `FileSaver` (FileSaverPlugin.java, desde o
  versionCode 3) para Transferências. Publicar com `--min-native 2` enquanto houver APKs 1.1.
- Modais em ecrã tátil não fazem foco automático (abria o teclado sozinho) — `ui/dialog.tsx`.
- Nunca `window.open('')` + `print()`: no app o WebView fica preso nessa página. PDFs com
  `htmlToPdf()` (`lib/htmlToPdf.ts`, iframe escondido + jsPDF) e depois `saveFile()`.
- Escolhas em formulários (destinatários, envio): `ChoiceList`/`CheckList` (`base/ChoiceList.tsx`),
  iguais nos modais de campanha; nada de grelhas de botões coloridos nem listas com scroll próprio.
- Offline: os GET da API ficam guardados no aparelho (`lib/offlineCache.ts`, IndexedDB, por
  utilizador, apagados no logout). Sem rede ou com 502/503/504/timeout, os três clientes
  (`utils/api.ts`, `lib/api.ts`, axios com `withOfflineCache`) devolvem a última cópia e
  `lib/serverStatus.ts` marca o servidor em baixo (verifica `/api/health` a cada 15 s). O painel
  mostra `ServerStatusBanner` e nunca esconde o conteúdo. Cliente axios novo → `withOfflineCache`.
  Para o utilizador só aparece o estado ("Sem ligação à internet"/"ao servidor"): nada de textos
  ou avisos sobre fila, cópias guardadas ou reenvio — o funcionamento offline é invisível.
  Nada de dados falsos (`getMockData`/`mockAuth`) quando a API falha.
- Fila offline (`lib/outbox.ts`, IndexedDB): mensagens da inbox, alterações de leads (PUT) e
  notas de leads feitas sem servidor (`isServerDownError`) ficam na fila e são enviadas por ordem
  quando ele volta (`SERVER_BACK_EVENT`/`online`). Cada tipo regista o envio com
  `registerOutboxSender`. As mensagens levam `client_id` (id da bolha `temp_…`); com
  `queued: true` a API devolve a já gravada em vez de enviar outra vez. Fila apagada no logout.
  Para testar escritas, nunca deixar a fila enviar para a API real (há contactos verdadeiros).
- "Servidor em baixo" = sem rede, tempo esgotado, ou 502/503/504 que NÃO seja JSON da API
  (página do proxy) ou que traga `code: 'SERVER_UNAVAILABLE'` (`isServerDownResponse`). Um 503
  normal da API (ex.: instância do WhatsApp inexistente) é um erro como os outros — senão a fila
  reenviava para sempre.

## Segurança (auditoria de 2026-12-01, relatório em `~/security-audit-skill/NEWVERSION-LEADSFLOWAPI/run-1`)

- Webhooks nunca escolhem a conta por um campo do pedido sem prova do remetente:
  - Evolution: endereço `/api/webhooks/evolution/messages/<token>` (HMAC do nome da instância,
    `evolution-webhook.service.ts`, chave `EVOLUTION_WEBHOOK_SECRET` → `CHANNEL_SECRETS_KEY`). As instâncias são migradas
    ao arrancar (`evolution_webhook_tokens`); sem token só passa para instâncias por migrar. Registar webhooks sempre
    com `evolutionWebhookUrl()`/`registerEvolutionWebhook()`.
  - Meta: `acceptMetaWebhook` verifica todos os ids que escolhem o canal (`routingIds`: entry, recipient, phone_number_id).
  - Telegram: só `/telegram/<token do bot>`; os bots são registados de novo ao arrancar.
  - Twilio: assinatura obrigatória (`validTwilioRequest`, endereço = `WEBHOOK_URL` + caminho).
  - n8n: `/api/webhooks/n8n/*` só com `N8N_WEBHOOK_SECRET` no cabeçalho `x-n8n-secret` (sem ele: 404).
- Endereços dados por utilizadores/webhooks: `safeFetch`/`fetchMedia` (`utils/safe-fetch.ts`, IP verificado na ligação
  e em cada redirecionamento). Nunca `fetch(url)` direto com um URL que não seja nosso.
- Instâncias da Evolution: `instanceBelongsToUser` (`utils/evolution-instance.ts`) em tudo o que recebe um nome de instância.
- Conversas por id em rotas novas: mesma regra de acesso da caixa de entrada (dono, dono da equipa, espaço de trabalho).
- Login: troca de palavra-passe → `passwordChanged()` (sessões terminam, tokens antigos deixam de valer por
  `password_changed_at`); códigos de 6 dígitos com 5 tentativas; Google respeita o 2FA e exige `state`;
  `email_proven` decide se uma conta pode ser ligada por email no login com Google.
- Identificação no widget do site é declarada, não provada: `findOrCreateLead({ unverified: true })`.

## Recuperação da API (`api/src/services/health.service.ts`)

- `/api/health` verifica a BD (`SELECT 1`, cache 5 s): 503 `SERVER_UNAVAILABLE` sem BD. `/health`
  (raiz) só diz se o processo responde — é o healthcheck do Docker.
- Erros de ligação à BD chegam ao `errorMiddleware` como 503 `SERVER_UNAVAILABLE`, mas só depois
  de confirmar que a BD está mesmo em baixo (ECONNREFUSED também vem do WhatsApp/e-mail).
- Vigilante (só `NODE_ENV=production`; `DISABLE_WATCHDOG=true` desliga): processo bloqueado > 90 s
  ou BD em baixo > 5 min → o processo termina e o `restart: unless-stopped` arranca-o de novo.
  Precisa de `init: true` no docker-compose (o PID 1 de um contentor ignora sinais vindos de dentro).
- SIGTERM (deploy): deixa terminar os pedidos em curso, até 8 s.
- Pesquisa: `matchesSearch` (`src/app/utils/search.ts`) — sem acentos, várias palavras.
- Idiomas (en/es/fr): os textos ficam em português no código; `src/app/i18n/domTranslator.ts` troca-os
  no ecrã pelo dicionário `src/app/i18n/locales/<idioma>.json`. Texto novo na interface →
  `node scripts/i18n/extract.mjs`, `node scripts/i18n/merge.mjs --split`, traduzir os `chunks/NN.src.txt`
  em `chunks/NN.json` ({ "índice": [en, es, fr] }, mesmas variáveis `{0}`) e `node scripts/i18n/merge.mjs`.
  Estados que vêm dos dados em minúsculas: `scripts/i18n/extras.json`. Conteúdo dos clientes
  (mensagens, emails) e nomes de idiomas levam `translate="no"`.
- Avisos: `toast` do sonner (`ui/sonner.tsx` deduplica mensagens iguais e tira ✅/❌/⚠️ do início).
- Ordem das camadas: cabeçalho z-30 < sidebar z-40 < barra inferior z-45 < gaveta 46/47 <
  modais ≥ 50 (Radix 9998/9999). Não voltar a pôr sidebar/cabeçalho com z-index alto.

## Armadilhas já encontradas (não repetir)

- **Overflow horizontal no telemóvel**: filho flex com texto longo precisa de `min-w-0`;
  campos de formulário já têm `min-width: 0` global (globals.css). Testar a 375px e
  confirmar `document.documentElement.scrollWidth === innerWidth`.
- **Regras CSS só do app** (`html.native-app …`) não aparecem no browser: testar com a
  classe `native-app` adicionada ao `<html>`. `white-space: nowrap` só em botões simples.
- **Closures antigas em listeners** (`resize`, etc.): usar ref para o valor anterior — o
  teclado do Android dispara `resize` (fechava o menu ao pesquisar).
- **Tailwind v4**: as variáveis de tema guardam componentes HSL → `hsl(var(--x))`.
  `space-y-*` é margem com especificidade 0 (um `mb-0` no filho estraga).
- **Botão default** é sempre a cor primária (no escuro era cinzento e parecia "Cancelar").
- **Capacitor `hostname: app.leadsflowapi.com`**: pedidos a esse host dentro da WebView são
  servidos pelos ficheiros locais — a API e os ficheiros têm de vir de outro host.
- **Ficheiros**: a API troca URLs do MinIO por `/api/files/<chave>` nas respostas JSON e
  WebSocket (`api/src/utils/storage-urls.ts`); uploads pré-assinados (`?X-Amz-…`) ficam
  diretos ao MinIO. `/api/inbox/media-proxy` não aceita endereços internos.
- **CORS da API**: pedidos sem `Origin` são recusados em produção, exceto as rotas em
  `noOriginRequiredPaths` (`api/src/middleware/cors.middleware.ts`).
- **Sessão**: access token JWT 24h, refresh 7 dias (renovação automática em `api.ts`); sem
  rede ao abrir o app usa o utilizador em cache em vez de terminar a sessão.

## Cópias de segurança (Administração → Cópias de segurança)

- `services/backup.service.ts` + `routes/admin-backups.routes.ts` (só admin): `pg_dump -Fc` → cifrado AES-256-GCM
  (`.lfbak`, chave `BACKUP_ENCRYPTION_KEY` ou, sem ela, `CHANNEL_SECRETS_KEY`) → bucket privado `MINIO_BACKUP_BUCKET`
  e, se configurado, S3 externo `BACKUP_S3_*` (R2/B2/AWS). A base de dados e o MinIO estão na mesma VPS: só o externo
  (ou descarregar) protege contra perder a VPS. Mudar a chave depois torna as cópias antigas ilegíveis.
- A lista vem do armazenamento (não de tabela). Criar/restaurar correm em segundo plano (Cloudflare corta aos 100 s);
  o resultado fica em `/tmp/leadsflow-backup-last.json`. Restaurar: escrever RESTAURAR + palavra-passe, cópia "antes de
  restaurar" automática, `pg_restore --clean --single-transaction`, depois a API reinicia (migrações correm de novo).
- Diária à hora `BACKUP_HOUR_UTC` (1 = 03:00 Maputo), guarda `BACKUP_KEEP` automáticas. `postgresql-client` no Dockerfile.
  Só a base de dados: ficheiros do MinIO (fotos, áudios, anexos) não entram. Importar pelo painel passa pelo Cloudflare (100 MB).

## Fluxos de remarketing

- Motor em `api/src/services/flow-execution.service.ts`: o estado de cada lead fica em `flow_enrollments`
  (passo atual, `next_run_at`), as esperas sobrevivem a deploys. Volta a cada 15 s com no máximo um lead por
  conta (4 envios/min, protege o WhatsApp de bloqueios). `DISABLE_FLOW_WORKER=true` desliga.
- Quem entra pelo tempo: `inactivity-scheduler.service.ts` (inatividade, parado na etapa, conversa parada).
  Eventos: `triggerFlowsForLead` (funil, tag, compra, pontuação). O mesmo lead só repete após `reentry_days`.
- Envio por canal e janela de 24 horas da Meta: `flow-send.service.ts`. Instagram/Messenger só até 24 horas
  depois da última mensagem do cliente; WhatsApp oficial fora disso só com modelo aprovado.
- Quem responde nunca fica sem resposta (`handleReply` + `runHandoffs`): a IA percebe a intenção (`flow-context.service.ts`, com
  palavras-chave como alternativa). Interessado/dúvida: `on_reply` (mover, tag, tarefa, aviso) e responde o assistente do canal;
  sem assistente (ou se ele ficar calado 3 min) segue a resposta automática, e ao fim de 2 horas sem resposta avisa de novo.
  "Sem interesse": tag `sem-interesse` e não volta a entrar. "Mais tarde": tarefa a 30 dias. "SAIR"/"parar": tag `nao-contactar`.
- Contexto: com `personalize` a IA adapta a mensagem à conversa (só factos da conversa; sem IA segue o texto). Cliente com mensagem
  sem resposta: só segue uma mensagem que a reconheça, senão passa à equipa. Equipa a falar ou conversa `pending`: o fluxo para.
- Passo novo: `flowTypes.ts` + `flowVisuals.tsx` + `FlowEditor.tsx` + `runStep` no motor + `flow-validation.ts`.
- Modelos em `src/app/components/remarketing/flowTemplates.ts` (com mensagens, tempos e ações).
- Nunca enviar texto genérico: passo sem mensagem é saltado e um fluxo incompleto não pode ser ativado.

## Voz dos assistentes

- Resposta a áudio: `[CONVERSA POR VOZ]` no prompt (curta, como numa chamada) → `toSpokenScript` (texto escrito passa a fala, números por
  extenso) → `generateElevenLabsAudio` (`ai.service.ts`). Modelo em `ELEVENLABS_TTS_MODEL` (por omissão `eleven_v4`, cai para `eleven_multilingual_v2` se recusado).
- Nada de SSML: os modelos v3/v4 não o processam. Só marcas da lista `ALLOWED_AUDIO_TAGS`; as outras são removidas para não serem lidas em voz alta.
- A voz é escolhida por assistente (`config.voice_id`); sem escolha usa `ELEVENLABS_DEFAULT_VOICE_ID`. Uma voz em inglês a falar português soa estrangeira.
- Links, emails ou mais de 600 caracteres seguem também por escrito. Se o áudio falhar, segue sempre o texto (`ctx.audioFellBack`).

## API de Conversões da Meta (`services/meta-conversions.service.ts`, Integrações → Meta)

- Eventos: Lead (sai como LeadSubmitted nas conversas de anúncios), QualifiedLead, AddToCart, InitiateCheckout,
  OrderCreated, Purchase (valor + moeda, ex.: MZN), OrderDelivered. Um de cada tipo por lead (`meta_events`
  UNIQUE lead_id+event_name). `business_messaging` + `ctwa_clid` quando o lead veio de um anúncio; senão CRM com dados cifrados.
- Ligação sem tokens: "Ligar pelo WhatsApp Business" → `POST /{WABA_ID}/dataset` (cria ou devolve) com o token do canal
  (`source: 'whatsapp'`, o token fica no canal, não nas definições). Exige `whatsapp_business_manage_events` (verificado no debug_token).
- Quem pede eventos: etapas do funil (mapeamento), assistentes (`[[CONVERSAO:Evento:valor:moeda]]`, só os autorizados em
  `assistant_events`), automações (passo `meta_event`) → `queueEvent` → fila do `metaConversionsWorker` (repete 3 vezes).
  Compra sem valor nem valor do negócio é recusada.

## Chamadas do WhatsApp atendidas por agentes de voz

- Só números WhatsApp Business (Cloud API Calling); o WhatsApp por QR não atende chamadas.
- Webhook `calls` → `services/whatsapp-calls.service.ts` → ponte `voice-bridge/` (Node, werift + opusscript:
  WebRTC/Opus da Meta ↔ WebSocket do agente ElevenLabs) → `pre_accept`/`accept` na Meta → `/start` na ponte.
  A ponte avisa o fim em `POST /api/webhooks/voice-bridge` (Bearer `VOICE_BRIDGE_TOKEN` = `BRIDGE_TOKEN` da ponte).
- A ponte é o serviço `voice-bridge` do docker-compose.yml principal (sem domínio; a API usa `http://voice-bridge:8090`
  e a ponte avisa `http://api:4000`). Precisa de UDP 10000–10100 aberto na firewall e `PUBLIC_IP` (IP real do
  servidor, não o do Cloudflare) no Coolify. Teste fechado: `cd voice-bridge && npm test`.
- `WHATSAPP_CALLS_ENABLED=false` por omissão: sem ela (e sem `VOICE_BRIDGE_URL`) o webhook ignora as chamadas e a
  secção "Chamadas do WhatsApp" em Agentes de voz não aparece. Escolha por número em `channels.settings.whatsapp_calls`;
  histórico em `voice_agent_calls` (`metadata.source = 'whatsapp_call'`). Quem fala primeiro é o agente, com a primeira frase
  do cliente (os modelos já dizem "assistente virtual"); aviso fixo da ponte só com `WHATSAPP_CALLS_DISCLOSURE` (repetia o "Olá").
  Mudar `CALL_STYLE`/`agentBody` → subir `AGENT_PROMPT_VERSION` (os agentes antigos são atualizados ao arrancar).
  Gravação: `GET /api/whatsapp-calls/calls/:id/audio` (MP3 do ElevenLabs, `record_voice`), "Ouvir chamada" no histórico.
  Agentes prontos em `voice-agents/agentTemplates.ts`; a API recusa guardar com campos `[ … ]` por preencher.
- Chamadas feitas pelo agente ("Ligar", `POST /api/whatsapp-calls/outbound`): a Meta exige autorização do cliente
  (`call_permission_request` por mensagem, só com a janela de 24 h aberta; 1 pedido/dia, 2/semana; dura 7 dias;
  resposta em `messages` → `interactive.call_permission_reply` → aviso no sino). Ponte: `POST /calls/outbound` (oferta) →
  Meta `connect` com `biz_opaque_callback_data` = id da linha → webhook `connect` BUSINESS_INITIATED com a resposta →
  `POST /calls/:id/answer`. A chave da sessão na ponte é a id da linha (`metadata.bridge_key`); nas recebidas é a wacid.
  A primeira frase e o objetivo vão como `conversation_config_override` (overrides ligados no agente).
- Limites (`services/voice-usage.service.ts`, chaves do plano `voiceAgents`/`voiceMinutes`/`voiceCallMinutes`; Business
  1 agente/60 min/10 min por chamada, Enterprise ilimitados/600/20): minutos de recebidas + feitas por período de faturação;
  sem minutos as recebidas são recusadas na Meta e não se liga; cada chamada é cortada pela ponte no menor entre o máximo
  do plano e o que resta; o mesmo número só liga 3 vezes / 20 min em 24 h; 20 s de silêncio desligam; sino aos 80 % e 100 %.
  Apagar um agente já não apaga as chamadas (FK SET NULL), senão os minutos voltavam a zero.
- Ferramentas dos agentes de voz (`services/voice-tools.service.ts`): client tools do ElevenLabs criadas uma vez na conta
  da plataforma (`POST /v1/convai/tools`, ids em `voice_tools`, atualizadas quando a definição muda) e ligadas por
  `tool_ids`. ElevenLabs `client_tool_call` → ponte → `POST /api/webhooks/voice-bridge/tool` → `runVoiceTool` → resultado.
  ver_horarios/marcar/remarcar/desmarcar (mesma agenda dos assistentes), mover_etapa e etiquetar (disparam o remarketing),
  guardar_contacto (nome, email, nota do lead), registar_conversao (só eventos autorizados), enviar_mensagem (janela de
  24 h), passar_equipa (aviso no sino). Cada chamada fica ligada a um lead e à conversa do WhatsApp desse número
  (`callContext`); no fim entra na conversa uma nota com a duração e a transcrição. Ferramenta nova → `TOOLS` + `runVoiceTool`.
  Por agente (`call_config`): `tools` (grupos de `TOOL_GROUPS`; o agente só recebe essas tool_ids e as instruções delas),
  `agenda` (dias, horário, duração — mesmas chaves do `agendaOptions`), `avatar_url` (`POST /api/whatsapp-calls/avatar`),
  `template_id`. Agentes prontos com plano mínimo (`TEMPLATE_PLAN` na API + `plan` em `agentTemplates.ts`): todos os planos
  os veem, os de cima com cadeado e upgrade. Fuso horário por conta (`utils/user-timezone.ts`, Definições → Perfil): usado nas
  marcações dos assistentes e dos agentes (`agendaOptions(..., tz)`).
- Follow-up dos agentes de voz (`services/voice-followup.service.ts`): no fim da chamada (depois da nota com a transcrição)
  a IA escreve UMA mensagem no WhatsApp com o combinado (só com a janela de 24 h aberta; `[[SEM_MENSAGEM]]` quando não há
  nada útil; `call_config.after_call_message=false` desliga). Chamadas agendadas em `voice_callbacks`: ferramenta
  `agendar_chamada` (grupo `chamadas`) e nova tentativa quando uma chamada feita não é atendida (até 2, a cada
  `VOICE_RETRY_HOURS`=3 h; `retry_no_answer=false` desliga). `voiceCallbackWorker` (1 min) liga dentro da agenda do agente,
  com minutos e autorização; sem autorização pede-a por mensagem e fica `waiting_permission` até o "sim" do cliente
  (`releaseWaitingCallbacks`). Nunca a "nao-contactar"/"sem-interesse" nem convertido/perdido. `DISABLE_VOICE_CALLBACKS=true` desliga.
- Passar a uma pessoa (`passar_equipa`, `call_config.human_transfer` ligado por omissão): marca `metadata.human_requested_at`, aviso no
  sino/telemóvel e devolve `waitHuman` à ponte (espera `VOICE_HUMAN_WAIT_SECONDS`=40 s com `user_activity` para o agente não desligar por
  silêncio; sem ninguém, `user_message` e o agente volta a falar). A pessoa atende em Agentes de voz (`JoinCallModal`: microfone, WebRTC do
  navegador/app) → `POST /api/whatsapp-calls/calls/:id/join` → ponte `/calls/:id/human` (`human-leg.js`). O agente só sai quando o áudio da
  pessoa liga; voz do cliente → pessoa (Opus reencaminhado), voz da pessoa → cliente (misturada com o som de fundo). O cliente fica na mesma
  chamada e no mesmo número. Se a pessoa sair, a chamada termina (`human_left` → terminate na Meta).
  Popup "Cliente à espera" em qualquer página (`IncomingHumanCall`, montado no Dashboard): WebSocket `voice:human_request` /
  `voice:human_done` e `GET /api/whatsapp-calls/waiting` ao abrir/voltar a ligação (com `noOffline`: nunca de uma cópia antiga).
  Na conversa do WhatsApp Business com agente a atender, o cabeçalho tem "Ligar com agente" (`ChatCallButton` → `CallModal` preenchido).
- Listas de chamadas (`services/voice-call-lists.service.ts`, `CallListModal`): números colados/CSV ou leads por etiqueta/etapa (até 1000) →
  `voice_callbacks` com `source = 'list'` e `metadata` (list_id, primeira frase com {nome}, pedido de autorização). O trabalhador liga UMA de
  cada vez por conta; sem autorização envia o pedido (mensagem com a janela aberta; fora dela o modelo aprovado com `call_permission_request`,
  variáveis com {nome}) e fica `waiting_permission` (falha ao fim de 7 dias). Progresso no GET → `lists`.
- Modelos com pedido de autorização de chamada: `call_permission: true` → componente `{ type: 'call_permission_request' }` (marketing ou
  utilidade, sem outros botões). Modelos prontos para a primeira mensagem em `settings/templatePresets.ts` ("Novo modelo" → em branco ou pronto).
- Som de fundo (`voice-bridge/src/ambience.js`, gerado na ponte, sem ficheiros): `call_config.ambience = { type: none|sala|escritorio|atendimento|cafe, volume: baixo|medio|alto, typing }` (`readAmbience`), enviado em `POST /calls` e `/calls/outbound`. Misturado no `nextFrame` por baixo da voz (baixa quando o agente fala); `typing` = teclado só enquanto uma ação corre (mínimo 1,2 s). Ouvir no painel: `GET /api/whatsapp-calls/ambience/preview` → ponte `/ambience/preview` (WAV). Agentes prontos começam com escritório baixo + teclado. Sons realistas: `ambience-sounds.service.ts` gera-os UMA vez com o ElevenLabs Sound Effects (`/v1/sound-generation`, PCM 24 kHz, 30 s em laço, conta da plataforma) e guarda-os em `voice_ambience_sounds` (mudar um texto → subir `AMBIENCE_SOUND_VERSION`); a ponte descarrega-os de `GET /api/webhooks/voice-bridge/ambience/:nome` ao arrancar (`ambience-sounds.js`: 48 kHz, nivelados, fim fundido no início). Sem eles, fica o sintetizado.
- Sincronização voz ↔ texto e equipas de agentes (o cliente não nota nada):
  - Memória: ao atender/ligar, `callMemory` (etapa, etiquetas, notas, marcações, últimas mensagens do WhatsApp e chamadas
    anteriores) vai em silêncio para o agente (`contextText` → `contextual_update` na ponte). O assistente escrito vê as
    chamadas: `getConversationHistory` inclui as notas `voice_call` como registo interno.
  - Equipa (`call_config.team` = ids dos colegas, `call_config.role` = função): o agente recebe a ferramenta `passar_colega`
    (grupo `colegas`, só com equipa) e a lista de colegas nas instruções. `handoffToColleague` devolve à ponte um `handoff`
    (sessão do colega, mesma voz de quem atendeu por `tts.voice_id`, instruções "não te apresentes", resumo + memória); a
    ponte (`switchAgent`) fecha o agente anterior, corta o que ele tinha por dizer e liga o colega na mesma linha. Até 3
    passagens por chamada; `metadata.current_agent_id` decide as ações/agenda a seguir. Uma conversa do ElevenLabs por agente
    (`conversation_ids`): transcrição e custos somados, gravação = MP3 juntos por ordem. Mudar nome/função → `refreshTeammates`.

## Testar sem a conta do utilizador

Nunca escrever credenciais reais. Sessão de demonstração local no browser (dev server):

```js
localStorage.setItem('leadflow_session_expires_at', String(Date.now() + 864e5));
localStorage.setItem('leadflow_mock_session', JSON.stringify({access_token:'mock_token_demo', user:{id:'demo-user', email:'demo@leadsflow.com', name:'Demo Teste'}}));
['leadsflow_welcome_video_seen','leadsflow_tour_completed','leadsflow_tour_notification_sent'].forEach(k=>localStorage.setItem(k,'true'));
location.href = '/dashboard';
```

Cai passado algum tempo (a API recusa o token); voltar a pôr. Não iniciar a API contra a
BD de produção; para testar rotas usar um harness com BD/armazenamento falsos.

## Forma de trabalhar com o utilizador

- Mostrar no browser (largura de telemóvel) antes de gerar APK novo quando a mudança é visual.
- Pedir antes de `git push`; nunca apagar ficheiros definitivamente.
- Commits em português, com o rodapé de coautoria.
