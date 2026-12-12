# Proteção de dados e restauração — VPS ANDROID

## O que roda sozinho
- **Backup automático diário** (`data/backups/auto/auto-*.tar.gz`): pacote completo
  (banco SQLite com snapshot consistente, projetos, uploads, configurações).
  Cada backup é **verificado na hora** (checksum de cada arquivo +
  `PRAGMA integrity_check` + contagens das tabelas) antes de qualquer backup
  antigo ser apagado. Retenção: 7 diários + 1 por semana (4 semanas) +
  1 por mês (3 meses).
- **Antes de atualizar** (update OTA) e **antes de importar/restaurar**: backup
  automático `pre-update-*` / `pre-import-*` / `pre-restore-*` em
  `data/backups/`. Se o backup pré-update falhar, a atualização não acontece.
- **Lixeira de 30 dias**: usuário do painel, conta de produto (Fábrica/Quadro/
  Otimizador/Bots/Loja), projeto, dado do `/api/db` e arquivo excluído vão para
  a lixeira — nada some na hora. Restaurar: `GET /api/trash` +
  `POST /api/trash/restore {kind,id}` (admin), conta de produto com
  `action=restore`, arquivo em `data/trash/`. Depois de 30 dias, purga.
- **Log de exclusão**: toda exclusão fica na auditoria (quem, o quê, quando);
  10+ exclusões em 1 hora geram alerta `mass_delete_alert` na auditoria.
- **JSON de estado** (contas dos produtos, chaves, Stripe, túneis, anúncios):
  escrita atômica com cópia `.bak` — queda de energia no meio da escrita não
  apaga o arquivo nem volta vazio.
- **Banco**: WAL + `synchronous=FULL` — commit confirmado não se perde se o
  aparelho desligar. Schema versionado (v3), migração só adiciona coluna.

## Testar a restauração (sem tocar na produção)
Painel/API (admin): `POST /api/portability/restore-test`
Importa o backup automático mais novo numa pasta temporária separada, confere
`integrity_check` e as contagens contra o manifesto, apaga a cópia e registra
o resultado (`lastRestoreTestAt/Ok` na config do backup automático).
Rode depois de qualquer mudança grande e pelo menos 1x por mês.

## Restaurar de verdade (passo a passo)
1. Painel → Sistema → Backups (ou Portabilidade): escolha o pacote
   (`auto-*`, `pre-update-*`, export manual) e baixe uma cópia se possível.
2. Restaure pelo painel (exige confirmação) **ou** importe o pacote em
   Portabilidade → Importar (exige `x-confirm-import: true`).
   Antes de trocar qualquer pasta, o sistema cria backup do estado atual
   (`pre-restore-*`/`pre-import-*`) e verifica o pacote inteiro
   (checksum + integridade do banco + contagens). Pacote corrompido é
   recusado com nada alterado.
3. O servidor reinicia sozinho e relê banco e configurações.
4. Confira: login do admin, lista de usuários/projetos, contas dos produtos.
5. Se algo estiver errado, restaure o `pre-restore-*`/`pre-import-*` do passo 2.

## Depende do dono (pronto no código, falta ele ligar)
- **Cópia fora do aparelho**: aponte `copyDir` na config do backup automático
  (`POST /api/portability/auto-backup/config {"copyDir":"/caminho"}`) para uma
  pasta sincronizada (Google Drive, cartão SD, outro disco). Sem isso, se o
  aparelho morrer, os backups morrem junto.
- **Segredos no backup automático**: defina a variável de ambiente
  `VPS_BACKUP_PASSPHRASE` (senha dele, 8+ caracteres) no aparelho. Com ela, as
  chaves entram no backup **criptografadas** (AES-256-GCM); sem ela, o backup
  automático não leva segredo nenhum (restaurar exige reconectar as chaves).
  A senha não é guardada em arquivo pela VPS — se ele esquecer, os segredos
  daquele backup não abrem (o resto dos dados abre normalmente).
- **Teste em aparelho real**: tudo acima foi provado em cópia temporária;
  falta rodar `POST /api/portability/restore-test` no aparelho dele e conferir
  o resultado no painel.
