# Custos/Limites — auditoria dos 13 erros (2026-12-12, local, sem push)

| # | Erro | Estado | Evidência |
|---|------|--------|-----------|
| 1 | Chave vazada | Protegido | Chaves só no servidor (`data/keys.json`, `stripe.json`, chmod 600, `data/` no `.gitignore`); `GET /api/keys` devolve só `has_key`; escrita só admin; nenhuma chave real no código/painel (grep). |
| 2 | 1.000 msg/hora p/ IA | Corrigido | Antes só o teto genérico 120/min/IP (7.200/h). Agora `/api/ai`: 60/h + 300/dia por usuário (`VPS_AI_MAX_PER_HOUR/DAY`), 429 + Retry-After. |
| 3 | Robô criando contas | Protegido + teto | Sem cadastro público: setup só do 1º admin, usuários só admin cria; login 5 falhas/15min, PIN remoto idem, API 120/min/IP. Contas de produto (token de serviço): teto 20.000 novas. |
| 4 | Trial ilimitado | Corrigido | Trial era até 730 dias e usuário comum inventava preço. Agora trial máx. 7 dias (30 admin), comum só `price_id` do catálogo, quantidade 1, sem customer_id/cupom. Link: Free 2h/Essencial 24h/Pro 72h, cooldown de regeneração, Master = fixo. |
| 5 | Conversa inteira p/ IA | Protegido | Chamada é prompt único (sem histórico), máx. 8.000 caracteres, saída máx. 1.024 tokens (inclusive Google, corrigido). |
| 6 | Modelo caro p/ "oi" | Corrigido | OpenRouter saiu de `openrouter/auto` (podia rotear p/ modelo caro) p/ `meta-llama/llama-3.1-8b-instruct` (troca só via `VPS_AI_MODEL_OPENROUTER`); Google `gemini-2.0-flash`, NVIDIA llama-3.1-8b. |
| 7 | Loop chamando IA/serviço a noite toda | Corrigido/protegido | Nenhum loop de IA. Polls com teto: updates GitHub 15min, update da VPS 6h, painel 30s (só tela visível), monitor 2s só na tela. Cron: sem sobreposição, log 1MB/execução e agora timeout 2h (`VPS_CRON_TIMEOUT_MIN`). Backup automático diário mantém 7. |
| 8 | Tela lendo banco inteiro | Corrigido/protegido | dbviewer paginado (máx. 200), auditoria 200, pagamentos 200; agora também usuários 1.000, produtos/preços 1.000, clientes/assinaturas 500, contas de produto paginadas (200/página), arquivos do projeto máx. 5.000, pasta máx. 2.000. Tamanho de projeto com cache 60s. Auditoria/eventos com poda (10 mil linhas) p/ robô não encher o disco. |
| 9 | Foto 5MB toda vez | Protegido | Painel é 1 HTML (~208KB) com gzip + ETag/304, sem imagem externa pesada. Upload máx. 100MB em stream (recusa com <200MB livres, corrigido), corpo JSON máx. 3MB, download em stream, editor máx. 1–2MB. |
| 10 | Fraude de SMS | Não se aplica | Nenhum SMS/OTP no projeto (grep vazio). |
| 11 | App como ChatGPT grátis | Corrigido (parcial) | `/api/ai` exige login e agora tem teto/hora e/dia por usuário. Decisão pendente: restringir IA só a admin? |
| 12 | Reembolso continuando a usar | Corrigido | Webhook `charge.refunded`/`charge.dispute.*`: reembolso total/disputa cancela assinaturas localmente na hora (plano/link derivam delas) e marca pagamentos. Cancelar também na Stripe = ação do dono no Dashboard. |
| 13 | Sem limite de gastos | Parcial | Tetos internos de IA (hora/dia) e anúncios (teto diário por IP real — header forjado não fura mais, corrigido). Limite de gasto nos provedores (OpenRouter/Google/NVIDIA/Stripe) só o dono configura nos dashboards. |

## Testes
Suíte completa verde: billing 10/10, cost-limits 5/5 (novo), dataprotection 23,
own-infra 48, portability 31, productusers 16, remote 34, security-audit 14,
updates 50. Sem push.

## Ações do Wenderson
1. Configurar limite de gastos/chave com teto no OpenRouter, Google AI e NVIDIA; conferir alertas de billing na Stripe.
2. No webhook da Stripe, incluir os eventos `charge.refunded` e `charge.dispute.created/closed` (senão o corte do item 12 não dispara).
3. Decidir: IA do painel só para admin ou equipe com teto atual (60/h, 300/dia)?
4. Ao reembolsar, cancelar também a assinatura na Stripe (Dashboard) p/ não cobrar de novo.
