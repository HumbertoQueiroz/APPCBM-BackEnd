# Publicar a API e o banco na Railway

A API e o PostgreSQL rodam como dois serviços de um mesmo projeto na Railway. O painel continua
na Vercel e o aplicativo aponta para o endereço público da API.

O que já está pronto no repositório:

| Arquivo | O que faz |
|---|---|
| `railway.json` | Build com `npm run build`, migrations com `npm run db:deploy` antes de cada versão entrar no ar, início com `npm start`, verificação de saúde em `/` e reinício automático em caso de falha |
| `package.json` | `build` gera o Prisma Client e compila; `prisma` passou para `dependencies` para estar disponível na hora da migration; Node 22 fixado em `engines` |
| `src/http/config.ts` | `TRUST_PROXY` aceita um número de saltos (`1` na Railway), para o IP real do usuário chegar ao limite de tentativas e à auditoria sem que o cliente possa forjá-lo |

Se a migration falhar, a versão nova não entra no ar e a anterior continua atendendo.

**Atenção:** serviços novos da Railway não leem mais o `railway.json` (o serviço deste projeto, criado em 22/12/2026, ignorou o arquivo). Em
*Settings* do serviço, preencha à mão os mesmos valores: *Build Command* `npm run build`, *Pre-deploy Command*
`npm run db:deploy`, *Start Command* `npm start`, *Healthcheck Path* `/` e reinício *On Failure*. Sem o
pre-deploy, a API sobe sem as tabelas novas e o login responde 500.

**Projeto atual:** `app193` na Railway, serviços `api` e `Postgres`, API em
`https://api-production-135a05fa.up.railway.app` (publicada automaticamente a cada push na `main`).

## 1. Criar o projeto

1. Na Railway, crie um projeto e adicione **Database → PostgreSQL**. O serviço se chamará `Postgres`.
2. No mesmo projeto, adicione **GitHub Repo → APPCBM-BackEnd** e escolha o branch que vai para produção.
   A Railway lê o `railway.json` sozinha.
3. Ainda não faça o deploy: configure as variáveis antes (passo 2). Se ele começar sozinho, vai falhar por
   falta de `JWT_SECRET`, sem prejuízo; basta refazer depois.

## 2. Variáveis do serviço da API

Em *Variables* do serviço da API:

| Variável | Valor |
|---|---|
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (referência ao banco pela rede interna; não copie a senha à mão) |
| `NODE_ENV` | `production` |
| `JWT_SECRET` | 64+ caracteres aleatórios: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |
| `CORS_ORIGINS` | Endereço do painel na Vercel, ex.: `https://app-cbm-web.vercel.app` (sem barra no fim; vários separados por vírgula) |
| `TRUST_PROXY` | `1` |
| `RESEND_API_KEY`, `EMAIL_FROM` | Chave e remetente do Resend (sem elas a recuperação de senha responde 503) |

Não defina `PORT`: a Railway informa a porta e a API já a usa. As demais variáveis do `.env.example`
são opcionais e têm valores padrão.

## 3. Domínio público

Em *Settings → Networking* do serviço da API, clique em **Generate Domain**. O endereço fica
`https://<nome>.up.railway.app` (pode trocar por um domínio próprio depois). Abra esse endereço:
a resposta deve ser `{"message":"API backend online.","db":"Banco de dados online"}`.

O PostgreSQL **não** precisa de domínio público para a API. Só ative o *TCP Proxy* do banco se for
importar dados ou fazer manutenção da sua máquina (passos 4 e 5), e desative depois.

## 4. Primeiro administrador (banco novo)

Com o banco vazio, crie o administrador inicial uma vez:

1. Adicione temporariamente `SEED_ADMIN_EMAIL` e `SEED_ADMIN_PASSWORD` nas variáveis da API.
2. Pela [CLI da Railway](https://docs.railway.com/guides/cli): `railway link` (escolha o projeto e o serviço
   da API) e depois `railway ssh`. Dentro do serviço: `npm run seed`.
3. Remova as duas variáveis, entre no painel e **troque a senha** desse administrador.

## 5. Levar os dados que já existem (opcional)

Para levar o conteúdo do banco atual em vez de começar vazio, faça **antes** do primeiro deploy da API:

1. Backup do banco atual: `pg_dump -Fc -d "<url do banco atual>" -f appcbm.dump`.
2. Ative o *TCP Proxy* do Postgres na Railway e copie `DATABASE_PUBLIC_URL` (aba *Variables* do Postgres).
3. Restaure: `pg_restore --no-owner --no-acl -d "<DATABASE_PUBLIC_URL>" appcbm.dump`.
4. Desative o *TCP Proxy* e faça o deploy da API: o `db:deploy` aplica só as migrations que faltam
   (entre elas a `20261222052940_auditoria_lgpd`).

Use as versões 17 de `pg_dump`/`pg_restore` ou mais novas. Pule o passo 4 se trouxer os dados: o administrador já existe.

## 6. Ligar o painel e o aplicativo

- **Painel (Vercel):** `REACT_APP_API_URL=https://<nome>.up.railway.app` e faça um novo deploy (a variável
  entra no build). Como a CSP do painel só permite conexões HTTPS, a API precisa ser `https://`.
- **Aplicativo (Expo):** `EXPO_PUBLIC_API_HOST=https://<nome>.up.railway.app` no `.env` do build.

## 7. Conferir depois do deploy

- [ ] `https://<nome>.up.railway.app/` responde com banco online.
- [ ] Login no painel funciona (se falhar com erro de CORS, confira `CORS_ORIGINS`).
- [ ] Em **Auditoria**, o seu login aparece com o **seu IP público**. Se aparecer um IP interno
      (`10.x`, `100.64.x`) ou o mesmo IP para todos, a Railway está passando por mais de um proxy:
      aumente `TRUST_PROXY` para `2` e confira de novo. Com o IP errado, o limite de 10 tentativas de
      login por minuto passaria a valer para todos os usuários juntos.
- [ ] Recuperação de senha envia o e-mail (Resend configurado).

## Manutenção

- **Backups:** ative os backups do volume do Postgres na Railway (*Backups* no serviço do banco) e faça um
  `pg_dump` antes de cada mudança de schema.
- **Retenção LGPD:** depois que o CBM definir o prazo, defina `RETENTION_MONTHS` e rode
  `npm run retencao` pelo `railway ssh` (simulação) e `npm run retencao -- --aplicar` para gravar.
  Pode virar um serviço agendado (*Cron Schedule*) da Railway usando o mesmo repositório com
  start command `npm run retencao -- --aplicar`.
- **Logs:** a aba *Deployments → View logs* mostra os logs da API (os de migration aparecem na fase *Pre-deploy*).
