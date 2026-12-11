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
