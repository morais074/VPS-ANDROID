# Link fixo sem mensalidade — pesquisa e arquitetura

Data: 2026-12-11. Pergunta do dono: a VPS é nossa, alternativa a AWS/Supabase,
sem pagar servidor, banco ou memória. Cliente na Bélgica compra um aplicativo,
cria a conta e entra de qualquer lugar do mundo por um **link fixo que nunca
muda**. Se Cloudflare/Tailscale limitarem, criamos nossa própria ferramenta.

## A física da coisa (sem mágica)

Quem está atrás de NAT/CGNAT (quase toda internet residencial e móvel no
Brasil) **não recebe conexão de fora**: não adianta abrir porta no roteador se
a operadora já coloca milhares de clientes atrás de um IP só. Por isso todo
acesso público a aparelho em casa usa um destes três caminhos:

1. **Relay/túnel**: o aparelho disca para fora até um endereço público fixo e
   mantém a conexão aberta; o visitante bate nesse endereço e o pedido volta
   pela conexão já aberta. É assim que Cloudflare Tunnel, ngrok, frp, rathole
   e Tailscale funcionam. O link é fixo quando o endereço do relay é fixo.
2. **IP público próprio + DNS dinâmico**: só funciona se a operadora entregar
   IP público de verdade (sem CGNAT) e permitir abrir porta. Em plano
   residencial brasileiro, normalmente não entrega.
3. **IPv6 público**: quando a operadora entrega IPv6 roteável, o aparelho pode
   ser alcançado direto — mas nem toda rede do cliente (Bélgica inclusa) tem
   IPv6, então não serve como único caminho para vender aplicativo.

Conclusão: link fixo para cliente no mundo inteiro exige **um endereço
público fixo em algum lugar**. Esse endereço pode ser gratuito; o software do
relay é nosso.

## Opções, da mais barata para a mais cara

### A. Nosso relay numa VM gratuita — R$ 0/mês (escolhida)

- Software: `services/owntunnel.js` + `scripts/relay-server.js` (Node puro,
  zero dependência, código nosso, auditável). Equivale ao frp
  (fatedier/frp, Apache-2.0, ~110 mil estrelas no GitHub) e ao rathole
  (Apache-2.0), mas integrado ao painel, com PIN/login/auditoria existentes.
- Onde rodar de graça: **Oracle Cloud Always Free** — VM ARM com 2 OCPUs e
  12 GB de RAM, 200 GB de disco e 10 TB/mês de saída, sem data para acabar
  (limites conferidos em dezembro de 2026; a Oracle cortou de 4/24 para 2/12
  em junho de 2026 e pode recolher VM ociosa abaixo de 20% de uso por 7 dias —
  um relay com clientes usando não é ocioso, mas vale monitorar). Cadastro
  pede cartão para verificação; conta Always Free sem upgrade não cobra.
- Alternativas gratuitas: Google Cloud e2-micro (regiões dos EUA), ou qualquer
  aparelho/PC com IP público de verdade.
- Link resultante sem domínio: `http://IP-DO-RELAY` (fixo, nunca muda) ou
  `https://IP` com certificado. Para HTTPS com nome bonito, ver item D.

### B. Cloudflare Tunnel nomeado — R$ 0/mês + domínio

Grátis em qualquer plano, mas o hostname fixo exige **domínio próprio** com
DNS na Cloudflare (documentação oficial: "A domain on Cloudflare (required to
publish applications)"). O link rápido `trycloudflare.com` muda a cada
reinício — serve para teste, não para cliente pagante. Continua disponível no
painel como alternativa.

### C. Tailscale / Headscale — privado, não é link de cliente

Tailscale grátis no plano pessoal e Headscale (BSD-3) é o servidor de
coordenação próprio. Ótimo para o dono acessar os próprios aparelhos; ruim
para cliente, porque exige app e conta em cada aparelho. Fica como
alternativa privada no painel.

### D. Domínio próprio — o único custo que não dá para inventar grátis

Nome com a marca (`app.moraisstore.com.br`) é registro anual: **.com.br custa
R$ 40/ano** no Registro.br (tabela vigente, conferida em dezembro de 2026).
Subdomínios gratuitos de terceiros existem, mas são emprestados: podem sumir,
mudar regra ou passar imagem amadora para quem paga. Recomendação: começar no
IP fixo gratuito; quando vender, registrar o domínio (R$ 40/ano) e apontar
para o relay com certificado gratuito Let's Encrypt — aí o link vira
`https://app.seudominio.com.br` para sempre.

## Regra comercial do link

- **Master (plano mais caro): link fixo permanente**, nunca muda, nunca expira.
- **Free/Essencial/Pro: link temporário que expira** (padrão: 2h/24h/72h,
  configurável no painel), com contagem regressiva na tela. Expirou, o cliente
  cai numa página honesta de upgrade; gerar outro respeita o tempo de espera
  do plano (padrão: 24h/12h/6h). O estado do plano vem das assinaturas Stripe
  registradas no billing da VPS.

## Vários aparelhos trabalhando juntos

O tablet central orquestra; outros aparelhos entram com código de pareamento
(uso único, 10 minutos) ou QR e executam tarefas da fila com a própria CPU,
RAM e disco: render, verificação de backup, tarefas de bot, hash. O painel
mostra quem está online, núcleos, RAM e disco livres e o que cada um fez.

Verdade simples: isso **divide tarefas** entre aparelhos — mais aparelhos,
mais tarefas ao mesmo tempo. Não existe somar a RAM de vários aparelhos num
programa só; cada tarefa roda inteira num aparelho. É assim que nuvem de
verdade escala também.

## Fontes

- Oracle Always Free (limites 2 OCPU/12 GB, 200 GB, 10 TB, recolhimento por
  ociosidade): documentação da Oracle via levantamentos de dez/2026 —
  https://leanopstech.com/blog/oracle-cloud-always-free-limits/ e
  https://fastero.com/blog/oracle-cloud-free-tier
- Cloudflare Tunnel exige domínio para hostname fixo:
  https://developers.cloudflare.com/tunnel/get-started
- frp/rathole/bore/Headscale (licenças e estado):
  https://awesome-repositories.com/q/reverse-tunnel
- Domínio .com.br R$ 40/ano: https://www.task.com.br/blog/quanto-custa-registrar-dominio-com-br
