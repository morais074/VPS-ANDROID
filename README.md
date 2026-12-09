# VPS-ANDROID

VPS completa no Android, via Termux. Baixa o repositório, roda o instalador e pronto: o aparelho vira uma VPS profissional, que só desliga quando você quiser.

Painel web em `panel/index.html` — a tela que o Wenderson mandou: Início, Projetos, Editor, Terminal, IA, Banco, Registros e Ajustes. Por enquanto o painel é um protótipo com dados de exemplo; o backend em Termux vai ligar os botões de verdade.

## Aparelhos de exemplo no painel

- Tablet M10 — 1800 MB
- A05 — 3800 MB

Projetos de exemplo: `studio-backend`, `bot-vendas`, `9router`.

## Instalação no Android (Termux)

1. Instale o Termux (F-Droid, não a Play Store) e o Termux:API.
2. No Android: Configurações > Bateria > Termux > Sem restrições. Desative a otimização de bateria do Termux, senão o Android mata a VPS dormindo.
3. Clone e instale:

```bash
pkg update && pkg install -y git
git clone https://github.com/morais074/VPS-ANDROID.git
cd VPS-ANDROID
bash install.sh
```

4. Para ligar a VPS:

```bash
bash vps.sh start
```

5. Para ver o painel no celular, abra `panel/index.html` no navegador, ou rode o servidor do painel:

```bash
bash scripts/serve-panel.sh
```

Depois abra no navegador: `http://localhost:8080`

## Nunca dormir

- `termux-wake-lock` é ativado pelo instalador e pelo `vps.sh start`.
- Mantenha o Termux aberto em segundo plano e o carregador conectado quando for deixar 24h.
- A VPS só desliga com `bash vps.sh stop`.

## O que o instalador faz

- `pkg update`, instala: `openssh`, `termux-services`, `python`, `nodejs`, `git`, `curl`, `wget`, `vim`, `htop`, `jq`, `termux-api`
- Configura armazenamento (`termux-setup-storage`)
- Ativa `sshd` e `termux-wake-lock`
- Cria as pastas `projects/` (seus projetos, qualquer linguagem) e `panel/`
- Cria o comando `vps` (atalho para `vps.sh`)

## Projetos

Coloque cada projeto em `projects/<nome-do-projeto>/`. Pode ser bot, site, API, qualquer linguagem. Para subir um projeto novo pelo painel, use Projetos > Adicionar projeto, com o link do GitHub.

## Próximos passos

- [ ] Ligar os botões do painel ao backend real (ligar/parar projetos, mover entre aparelhos)
- [ ] IDE no navegador + edição com IA
- [ ] Sistema de atualização (OTA): botão que analisa um arquivo e injeta atualização automática, sem reinstalar
- [ ] Testar os projetos Fábrica de Vídeos e o outro projeto de teste nesta VPS
