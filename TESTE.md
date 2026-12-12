# Teste da VPS + IDE — passo a passo (emulador primeiro)

Segue na ordem. Em cada passo está o que você tem que ver. Se algo der diferente, me manda um print da tela que eu resolvo.

## Parte 1 — Instalar (uma vez só)

1. Instala o **Termux** e o **Termux:API** pelo **F-Droid** (não usa a Play Store, a versão de lá é velha e quebra).
   - ✅ Você vê: os dois apps instalados.
2. Abre o Termux e cola este comando, aperta Enter:
   ```
   pkg update && pkg install -y git
   ```
   - ✅ Você vê: várias linhas passando e no fim volta o cursor esperando comando. Se perguntar algo com `[Y/n]`, aperta `y` e Enter.
3. Cola:
   ```
   git clone https://github.com/morais074/VPS-ANDROID.git
   ```
   - ✅ Você vê: `Cloning into 'VPS-ANDROID'...` e termina sem erro. Se pedir usuário/senha do GitHub, é porque o repositório está privado: usa um token do GitHub como senha (me pede que eu te guio).
4. Cola:
   ```
   cd VPS-ANDROID && bash install.sh
   ```
   - ✅ Você vê: a instalação rodando (demora uns minutos na primeira vez) e no fim **"Instalação concluída"** com as instruções. No meio tem que aparecer **"Node OK"** com a versão.
   - ❌ Se aparecer erro de Node antigo: roda `pkg update && pkg upgrade nodejs` e depois `bash install.sh` de novo.

## Parte 2 — Ligar e entrar

5. Cola:
   ```
   vps start
   ```
   - ✅ Você vê: **"VPS online"** e **"Painel: http://localhost:8080"**.
6. Abre o navegador do emulador/celular e entra em:
   ```
   http://localhost:8080
   ```
   - ✅ Você vê: a tela **"Criar administrador"** (primeiro acesso).
7. Cria seu usuário e uma senha com **no mínimo 8 caracteres, com letra e número** (exemplo de formato: `morais2026`). Confirma a senha e toca em **Criar administrador**.
   - ✅ Você vê: o painel aberto na tela **Início**, com memória real do aparelho e o menu lateral (no celular, a barra de baixo com Início, Projetos, Editor, Terminal e Mais).

## Parte 3 — Testar o principal

8. **Projetos**: toca em Projetos → **Adicionar projeto**, nome `teste`, cria.
   - ✅ Você vê: o projeto `teste` na lista.
9. **Editor (IDE)**: toca em Editor, escolhe o projeto `teste`, cria/abre um arquivo `ola.js` e escreve:
   ```js
   console.log("oi, VPS");
   ```
   Aperta **Salvar** (ou Ctrl+S no teclado).
   - ✅ Você vê: o arquivo salvo, sem erro, e ele continua lá se você recarregar a página.
10. **Terminal**: toca em Terminal, digita `echo oi` e envia.
    - ✅ Você vê: a resposta `oi` na tela.
11. **Monitor**: toca em Monitor (no celular: Mais → Monitor).
    - ✅ Você vê: CPU, memória e processos reais do aparelho, atualizando.
12. **Backup**: Mais → Backups → criar backup.
    - ✅ Você vê: um arquivo `backup-....tar.gz` na lista.
13. **Segurança**: Mais → Segurança → rodar a auditoria.
    - ✅ Você vê: **nota 100, 9 de 9** verificações aprovadas.
14. **Atualização**: Ajustes → **Verificar atualizações**.
15. **Central de Atualizações**: Administração → **Atualizações** → **Verificar todos**.
    - ✅ Você vê: um cartão por app (Quadro, Fábrica, Otimizador, Bot, VPS) com versão atual × publicada, changelog e estado honesto (erro 404 = repo privado sem token em Ajustes > Conexões; Otimizador pede preencher o repo). Rollout/forçar/Publicar funcionam por app e ficam no Histórico.
    - ✅ Você vê: ou "já está atualizado", ou o aviso **"Há uma atualização disponível, deseja atualizar?"** — tocando em sim, ele atualiza e reinicia sozinho, e o painel volta em alguns segundos (pode precisar recarregar a página).

## Parte 4 — Nunca dormir e desligar

15. Deixa o Termux aberto em segundo plano e o carregador conectado. A VPS **não dorme** (wake-lock ligado).
    - ⚠️ No Android de verdade: Configurações > Bateria > Termux > **Sem restrições**, senão o Android mata a VPS.
16. Para desligar quando **você** quiser, no Termux:
    ```
    vps stop
    ```
    - ✅ Você vê: **"VPS desligada"** e o painel para de abrir.
17. Para ligar de novo: `vps start` e abre o painel — seu usuário, projetos e arquivos continuam lá.

## Se algo der errado

- **Painel não abre**: no Termux, `vps status`. Se estiver parado, `vps start`. Se der erro, `tail logs/server.log` e me manda print.
- **Esqueci a senha**: `vps stop`, depois `rm data/vps.db` (dentro da pasta VPS-ANDROID), `vps start` — o painel pede criar o administrador de novo. Projetos e arquivos ficam.
- **SSH não liga**: `ssh-keygen -A` e depois `sshd`. Se persistir, me manda print.

## Parte 5 — Bot da loja (MORAIS STORE) na VPS, com auto-update

O bot do Discord mora na VPS e **se atualiza sozinho**: quando o Morais
modifica o bot e sobe pro GitHub, em até 3 minutos a VPS baixa a versão
nova e reinicia o bot. Se a versão nova quebrar, ele volta sozinho pra
anterior. Você não precisa fazer nada nas atualizações.

1. No painel: **Ajustes > Conexões** → conecte o **GitHub** (token).
2. **Projetos > Novo projeto**: nome `morais-store-bot`, link
   `https://github.com/morais074/morais-store-bot`.
   - ✅ Você vê: o projeto aparece na lista (clonou o repo privado).
3. No Termux:
   ```
   cd ~/VPS-ANDROID/projects/morais-store-bot
   bash install-vps.sh
   python3 configurar.py
   ```
   Cole o token do bot do Discord, a chave Stripe de teste (`sk_test_...`)
   e um token do GitHub quando pedir. Os valores ficam escondidos e
   gravados só no aparelho (`.env`, permissão 600). **Nunca mande no chat.**
4. No painel: **Projetos > morais-store-bot > Ligar**.
   - ✅ Você vê no Discord: a loja se reorganiza sozinha (vitrines,
     categorias, cargos, avaliações, download, suporte) e o bot online.
5. Teste a compra: vitrine → **Comprar agora** → ticket abre → país →
   plano → Pix → QR Code na página da Stripe (teste) → cargo **Cliente**
   e chave no privado.
6. Daí em diante: `vps start` liga a VPS **e o bot junto**; `vps stop`
   desliga os dois. Logs do bot: `projects/morais-store-bot/logs/`.


## Parte 6 — Mudar de provedor (portabilidade)

1. No painel: **Sistema → Backups → Mudar de provedor → Exportar tudo e baixar**. Você tem que ver o download de um arquivo `morais-vps-export-....tar.gz`.
2. No Termux: `vps verify ~/Downloads/morais-vps-export-*.tar.gz` (ajuste o caminho). Tem que dizer **"Pacote ÍNTEGRO: todos os checksums conferem"** com a contagem de arquivos/projetos/usuários.
3. Teste de verdade (emulador ou aparelho reserva): instale a VPS lá, crie o administrador, importe o pacote pelo painel (**Importar pacote**) ou com `vps import <arquivo> --yes`. A VPS reinicia sozinha; entre com seu usuário de sempre e confira projetos e dados — tem que estar tudo lá.
4. Backup automático: em **Sistema → Backups**, confira "Backup automático" ligado e toque em **Rodar agora**. Tem que criar um `auto-....tar.gz` na pasta indicada.


## Parte 7 — Stripe (pagamentos dos produtos/bots/assinaturas)

A VPS em si não é vendida; isto é a infraestrutura para cobrar pelos seus
produtos a partir dela. Teste tudo em **modo teste** primeiro.

1. No Dashboard da Stripe (modo teste): **Developers > API keys** → copie a
   **Secret key** (`sk_test_...`). **Nunca mande no chat.**
2. No painel: **Ajustes > Conexões > Stripe** → cole a chave → **Conectar**.
   - ✅ Você vê: ponto verde, nome da conta e **modo teste**.
3. Toque em **Sincronizar produtos e preços**.
   - ✅ Você vê: a contagem e a tabela com produto, preço, tipo e Price ID
     (os produtos que já existem na sua conta de teste).
4. Webhook (confirmação automática de pagamento): a Stripe precisa alcançar
   a VPS por uma **URL pública HTTPS** (domínio ou túnel apontando para a
   porta do painel). Em `localhost` ela não chega — sem webhook, o checkout
   até abre, mas a assinatura não é confirmada sozinha no banco.
   - Dashboard (modo teste): **Developers > Webhooks > Add endpoint** →
     URL `https://SUA-URL/api/stripe/webhook` → eventos:
     `checkout.session.completed`, `customer.subscription.created`,
     `customer.subscription.updated`, `customer.subscription.deleted`,
     `invoice.paid`, `invoice.payment_failed`.
   - Copie o **Signing secret** (`whsec_...`) e cole no painel em
     **Ajustes > Conexões > Stripe > Webhook > Guardar secret**.
   - ✅ Você vê: "Signing secret guardado".
5. Compra de teste: crie um checkout de assinatura pela API (com sua sessão
   do painel) usando um `price_id` da tabela e URLs reais de sucesso/
   cancelamento, abra o link e pague com o cartão de teste `4242 4242 4242 4242`
   (qualquer validade futura e CVC).
   - ✅ Você vê: em **Ajustes > Conexões > Stripe**, "Assinaturas
     registradas: 1 (1 ativa(s)/teste)"; no Dashboard, o webhook com
     resposta 200. Reenviar o mesmo evento no Dashboard responde
     `duplicate: true` e não duplica nada.
6. **Virar LIVE** (só quando for vender de verdade): conecte a chave
   `sk_live_...` no painel (ele avisa **MODO LIVE**), crie o endpoint de
   webhook no modo live e cole o novo `whsec_` (o antigo é limpo
   automaticamente ao trocar de modo), sincronize o catálogo de novo
   (teste e produção são catálogos separados) e faça uma compra real
   pequena de conferência.

## Parte 8 — Acesso de qualquer lugar do mundo

1. Com a VPS ligada (`vps start`), abra o painel em `http://localhost:8080` e entre como admin.
2. Vá em **Ajustes > Acesso remoto**. Se aparecer **Instalar cloudflared**, toque e espere terminar (no Termux ele instala pelo `pkg`).
3. Defina um **PIN extra** de 6 a 12 dígitos que só você sabe.
4. Toque em **Ligar acesso remoto**. Em alguns segundos aparece o link `https://....trycloudflare.com` e o QR Code. (Se o link não aparecer, a tela mostra o erro real — confira se o aparelho tem internet.)
5. Teste de fora de verdade: desligue o Wi-Fi do outro celular (use os dados móveis), aponte a câmera para o QR Code, digite o PIN e depois seu usuário e senha. O painel tem que abrir igual ao de casa.
6. Teste a segurança: abra o link numa janela anônima sem digitar o PIN — não pode passar da tela do PIN. Erre o PIN 5 vezes — ele bloqueia por 15 min.
7. Toque em **Desligar agora** e recarregue o link no outro celular: tem que parar de abrir na hora.
8. Ligue de novo, deixe **Religar sozinho** ligado, rode `vps stop` e depois `vps start` no Termux: o acesso volta sozinho (o link rápido pode mudar — pegue o novo no painel ou com `vps remote`).
9. Opcional — compartilhar um projeto: ligue um projeto que rode numa porta (ex.: 3000), em Ajustes > Acesso remoto adicione o share dele e abra o link do projeto nos dados móveis.
10. Opcional — Tailscale: instale o app nos dois aparelhos, entre na mesma conta, cole o endereço `100.x` deste aparelho na tela de Acesso remoto e toque em **Testar endereço**.

Lembretes: nunca compartilhe o link público nem a senha; o link rápido muda quando o túnel reinicia; para link fixo no seu domínio, use a opção **Link fixo** com conta Cloudflare.


## Parte 9 — Nosso túnel, link por plano, anúncio +20 e dispositivos

1. Relay: numa VM gratuita (Oracle Always Free) ou aparelho com IP público,
   rode `bash scripts/setup-relay.sh` e anote IP + token impressos.
2. Painel > Ajustes > **Nosso túnel**: cole endereço do relay, token e link
   fixo; **Salvar** e **Ligar nosso túnel**. Tem que aparecer "Conectado".
3. De outro celular nos dados móveis, abra o link fixo + `/quadro`: cai no
   login do Quadro. Crie conta e entre — funciona de qualquer país.
4. Sem assinatura Master, o acesso direto é barrado (página de upgrade).
   Gere o **link temporário** no painel, abra: funciona, com contagem
   regressiva na tela. Quando expirar, para e mostra a página de upgrade.
5. Na página de expirado, toque **Assistir anúncio: +20 minutos** (modo teste
   rotulado): o link volta por +20 min; repetir empilha.
6. Ajustes > **Anúncios**: confira modo teste, tier-1, minutos/teto por app e
   estatísticas com receita zero. Gere o token do Quadro e ponha
   `VPS_ADS_URL`/`VPS_ADS_TOKEN` no servidor dele.
7. Ajustes > **Dispositivos trabalhando juntos**: gere código, no outro
   aparelho rode `node scripts/worker-node.js --central http://IP:8080 --code
   CODIGO`, crie uma tarefa e veja ela concluir no segundo aparelho.
