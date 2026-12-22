# App193 — API

API do sistema de acionamento de emergências do **Corpo de Bombeiros Militar de
Campo Verde (MT)**. Recebe as ocorrências registradas pelos cidadãos no
aplicativo mobile e serve o painel de despacho utilizado pela guarnição.

Trabalho de conclusão do curso de Análise e Desenvolvimento de Sistemas —
IFMT Câmpus Campo Verde. Trabalho reconhecido com **Troféu de Mérito
Estudantil** na 1ª Jornada de Ensino, Pesquisa e Extensão do câmpus, em 2025.
![alt text](IMG_20251206_095643.jpg)

## Stack

Node.js · TypeScript · Fastify 5 · Prisma 6 · PostgreSQL · Zod · JWT · bcrypt · Vitest · Docker · Biome

## Rodando localmente

Requisitos: Node.js 20+ e Docker.

```bash
git clone https://github.com/HumbertoQueiroz/APPCBM-BackEnd
cd APPCBM-BackEnd
npm install
cp .env.example .env          # preencha as senhas e o JWT_SECRET

docker compose up -d          # sobe o PostgreSQL na porta 5444
```

O `docker-compose.yml` não guarda segredos: lê o usuário, a senha e o banco do
`.env`. **Preencha o `.env` antes do `docker compose up`.**

> O PostgreSQL só aplica `POSTGRES_PASSWORD` na primeira vez em que cria o
> volume. Se a pasta `backup/` já existe com uma senha antiga, troque a senha
> dentro do banco (`ALTER USER ... PASSWORD ...`) ou apague a pasta para
> recriar o banco.

Aplique as migrations, popule a base e suba o servidor:

```bash
npx prisma migrate deploy
npm run seed                  # cria o administrador de SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD
npm run dev                   # http://localhost:8080
```

O endpoint raiz (`GET /`) responde com o status da API e a conectividade com o
banco.

### Atualizando um banco que já existe

A versão atual traz uma migration nova (`operacoes_fase2`): viaturas com
prefixo/situação/ativa, ocorrências com cancelamento, duplicidade, origem e data
de encerramento, usuários com ativo/aceite dos termos e índices. Ela preenche os
dados antigos (data de encerramento das ocorrências finalizadas e situação das
viaturas em atendimento). Aplique com `npx prisma migrate deploy` e **faça um
backup antes**.

## Testes

Os testes rodam contra um PostgreSQL **exclusivo para testes** e **apagam todos
os dados desse banco**. Por segurança, só executam se `TEST_DATABASE_URL`
apontar para um banco com "test" ou "verify" no nome.

```bash
docker run -d --name appcbm-test-db -e POSTGRES_PASSWORD=teste -e POSTGRES_DB=appcbm_test -p 5470:5432 postgres:17-alpine

export DATABASE_URL="postgresql://postgres:teste@localhost:5470/appcbm_test?schema=public"
export TEST_DATABASE_URL="$DATABASE_URL"
npx prisma migrate deploy
npm test                      # 174 testes: autenticação, perfis, despacho, marcos, duplicidade, concorrência, validação, relatórios, e-mail e recuperação de senha
npm run typecheck
```

## Publicação (Railway)

A API e o PostgreSQL estão prontos para a Railway (`railway.json`): build, migrations antes de cada
deploy, verificação de saúde e reinício automático. Passo a passo em [docs/DEPLOY_RAILWAY.md](docs/DEPLOY_RAILWAY.md).

## Variáveis de ambiente

Veja `.env.example` (todas comentadas).

| Variável | Descrição |
|---|---|
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Credenciais do contêiner PostgreSQL (lidas pelo `docker-compose.yml`) |
| `DATABASE_URL` | String de conexão do PostgreSQL |
| `JWT_SECRET` | Segredo dos tokens (mínimo de 32 caracteres). **Obrigatório em produção** |
| `CORS_ORIGINS` | Origens autorizadas no navegador, separadas por vírgula. **Obrigatório em produção** |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD` | Administrador criado por `npm run seed` |
| `CITIZEN_TOKEN_TTL` / `PANEL_TOKEN_TTL` | Validade da sessão do cidadão (padrão `30d`) e do painel (padrão `12h`) |
| `LOGIN_RATE_LIMIT` / `GLOBAL_RATE_LIMIT` | Tentativas de login e requisições por minuto, por IP |
| `DUPLICATE_RADIUS_METERS` / `DUPLICATE_WINDOW_MINUTES` | Critério de duplicidade de ocorrências (padrão 200 m e 15 min) |
| `TRUST_PROXY` | Número de proxies na frente da API (`1` na Railway). `true` confia em todos, mas permite forjar o IP |
| `RESEND_API_KEY`, `EMAIL_FROM` | Envio de e-mail pelo [Resend](https://resend.com) (veja "E-mail" abaixo) |
| `PASSWORD_RESET_TTL_MINUTES`, `PASSWORD_RESET_MAX_ATTEMPTS`, `PASSWORD_RESET_COOLDOWN_SECONDS` | Validade (30 min), tentativas (5) e intervalo entre pedidos (60 s) do código de redefinição |

## E-mail (Resend)

A API envia dois e-mails: o **código de redefinição de senha** e o **aviso de senha alterada**.
O envio usa a API do [Resend](https://resend.com/docs/api-reference/emails/send-email) (`POST /emails`),
sem dependência extra.

Para ativar em produção:

1. Crie uma conta no Resend e **verifique o domínio** que enviará os e-mails (registros DNS de SPF e DKIM).
2. Crie uma chave em *API Keys* (permissão de envio é suficiente).
3. Defina `RESEND_API_KEY` e `EMAIL_FROM` (ex.: `App193 <nao-responda@seudominio.com.br>`) no ambiente da API.

Sem isso, em desenvolvimento o e-mail é **escrito no console** (útil para testar o fluxo sem enviar nada);
em produção a rota `/forgot-password` responde `503`. Enquanto o domínio não estiver verificado, o Resend só
entrega para o e-mail dono da conta (remetente de teste `onboarding@resend.dev`).

**Como a recuperação de senha funciona:** o código de 6 dígitos vale 30 minutos, tem no máximo 5 tentativas e
só pode ser usado uma vez; no banco fica apenas o hash dele. Um novo pedido invalida o anterior, pedidos em
sequência (menos de 60 s) não geram outro e-mail, e a resposta é igual para e-mails cadastrados ou não. Ao
redefinir (ou trocar) a senha, as sessões abertas antes deixam de valer e a pessoa recebe um aviso por e-mail.
O envio acontece em segundo plano; se o provedor falhar, o erro vai para o log (sem o destinatário) e o código
é invalidado.

## Autenticação e perfis

O login (`/login-user` no aplicativo, `/login-admin` no painel) devolve um
**token JWT**, enviado depois em `Authorization: Bearer <token>`. A identidade
vem **sempre do token**: nenhuma rota aceita e-mail no corpo ou na URL para
identificar quem faz a chamada. O perfil é lido do banco a cada requisição, então
desativar um usuário ou mudar o perfil vale na hora.

| Perfil | Quem é | O que pode |
|---|---|---|
| `CIDADAO` | Usuário do aplicativo | Registrar, acompanhar e cancelar as próprias ocorrências |
| `ATENDENTE` | Militar no painel | Lista e detalhe de ocorrências, chamado manual, despacho, marcos, encerramento, trote, cancelamento, duplicidade, relatórios, consulta da frota |
| `ADMIN` | Militar com permissão de administrar | Tudo do atendente, mais viaturas e usuários |

## Endpoints

### Conta

| Método | Rota | Perfil | Descrição |
|---|---|---|---|
| `POST` | `/login-user` | — | Login do cidadão (limitado por IP) |
| `POST` | `/login-admin` | — | Login do militar (limitado por IP) |
| `POST` | `/create-user` | — | Cadastro do cidadão, com o aceite dos termos (`acceptTerms`). Já devolve a sessão. E-mail, CPF ou telefone já cadastrados dão sempre `409 CADASTRO_NAO_CONCLUIDO`, sem dizer qual repete |
| `POST` | `/forgot-password` | — | Envia por e-mail um código de 6 dígitos. Responde igual para conta existente ou não |
| `POST` | `/reset-password` | — | Troca a senha com o código recebido (`email`, `code`, `newPassword`) |
| `GET` | `/me` | qualquer | Dados da sessão |
| `POST` | `/me/password` | qualquer | Troca de senha (exige a senha atual) |

### Cidadão

| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/create-occurrence` | Registra a ocorrência. Responde `409 POSSIVEL_DUPLICIDADE` se há outra parecida aberta; reenvie com `confirmDuplicate: true` para registrar mesmo assim |
| `GET` | `/my-occurrences` | Ocorrências do cidadão com a linha do tempo do andamento |
| `POST` | `/occurrences/:id/cancel` | Cancela (ou, se já despachada, registra o pedido de cancelamento) |

### Painel — ocorrências e atendimento

| Método | Rota | Descrição |
|---|---|---|
| `GET` | `/occurrences` | Lista com filtros (`status`, `type`, `from`, `to`, `q`), paginação e contadores. Padrão: abertas, da mais urgente para a menos |
| `GET` | `/occurrences/:id` | Detalhe com atendimentos, viaturas, histórico e tempos |
| `POST` | `/occurrences/manual` | Chamado recebido por telefone, cadastrado pelo atendente |
| `POST` | `/occurrences/:id/dispatch` | Despacha viaturas (bloqueia viatura ocupada, inativa ou em manutenção) |
| `POST` | `/incident-responses/:id/milestones` | Marcos em ordem: `SAIDA` → `CHEGADA_LOCAL` → `HOSPITAL` (opcional) → `RETORNO` |
| `POST` | `/incident-responses/:id/notes` | Observação, comunicação ou ligação no histórico |
| `POST` | `/occurrences/:id/finish` | Encerra com a descrição final e libera as viaturas. Sem atendimento registrado responde `409 SEM_ATENDIMENTO` (a descrição não se perde) |
| `POST` | `/occurrences/:id/reopen` | Reabre uma ocorrência encerrada, com motivo. Com atendimento volta para `ATENDENDO`; sem atendimento (trote antes do despacho) volta para `REGISTRADO` e o motivo fica em `closeReason` (`Reaberta: ...`) |
| `POST` | `/occurrences/:id/trote` | Marca como trote (com motivo) e encerra; ou desmarca (`value: false`), o que **reabre** a ocorrência: `REGISTRADO` sem atendimento, `ATENDENDO` com atendimento. O motivo de trote some e o histórico registra quem desmarcou |
| `POST` | `/occurrences/:id/cancel` | Cancela com motivo |
| `POST` | `/occurrences/:id/duplicate` | Marca como duplicada de outra ocorrência **aberta** (`ofId`); original encerrada, cancelada, trote ou já duplicada responde `409 ORIGINAL_INVALIDA` |
| `GET` | `/reports/occurrences` | Relatório por período, tipo e situação, com tempos de resposta. `format=csv` exporta |

### Painel — frota e usuários

| Método | Rota | Perfil | Descrição |
|---|---|---|---|
| `GET` | `/vehicles` | atendente, admin | Frota com a situação atual |
| `POST`, `PATCH` | `/vehicles`, `/vehicles/:id` | admin | Cadastro e manutenção (prefixo, placa, manutenção, inativar) |
| `GET`, `POST`, `PATCH` | `/admin/users`, `/admin/users/:id` | admin | Usuários internos e cidadãos; perfil, ativação e redefinição de senha (que derruba as sessões abertas). `PATCH` sem nenhum campo válido responde `400 SEM_ALTERACAO`; o último administrador ativo não pode ser rebaixado nem desativado (`409 ULTIMO_ADMIN`) |

## Contrato da API

**Erros de validação** (HTTP 400) têm sempre o mesmo formato, em português e sem o prefixo `body/`:

```json
{ "message": "O motivo deve ter no máximo 500 caracteres.", "code": "VALIDACAO", "field": "reason" }
```

Com vários campos errados, `message` junta as frases e `field` é o primeiro campo. Os demais erros
(`401`, `403`, `404`, `409`...) seguem `{ "message", "code" }`, com códigos como `STATUS_INVALIDO`,
`SENHA_FRACA`, `CPF_INVALIDO`, `TELEFONE_INVALIDO`, `COORDENADAS_INCOMPLETAS`, `DATA_INVALIDA` e `SEM_ALTERACAO`.
Corpo grande demais (`413 CONTEUDO_GRANDE_DEMAIS`), tipo de conteúdo não suportado (`415`), JSON inválido
(`400 JSON_INVALIDO`), cabeçalho ou endereço grande demais (`431 CABECALHO_GRANDE_DEMAIS`) e rota inexistente (`404`)
também respondem em português.

**Ids.** Todo id numérico cabe em `Int4` (1 a 2.147.483.647). Na rota, um id inválido ou acima disso responde
`404`; no corpo (`ofId`, `vehicleIds`), `400`. Na busca (`q`), um número só vira busca por id se couber em `Int4`.

**Limites de texto.**

| Campo | Limite |
|---|---|
| Motivo de trote e de cancelamento | 3 a 500 caracteres |
| Motivo de encerrar e de reabrir | 1 a 2000 caracteres |
| Busca (`q`) | até 100 caracteres (`%`, `_` e `\` valem como o próprio caractere) |
| Viatura | prefixo até 30, tipo até 60, modelo até 60, observações até 500; placa `^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$` (a API põe em maiúsculas e tira o hífen) |
| Usuário interno | nome até 50, cargo até 60, rua até 150, número até 20, bairro até 80, cidade até 80, CEP com 8 dígitos (a máscara é aceita), UF com 2 letras, matrícula só dígitos (3 a 20) |
| Cadastro do cidadão | nome de 5 a 50 caracteres com pelo menos duas palavras com letras (acentos, apóstrofo, hífen e ponto; sem número nem emoji); rua, bairro, cidade e complemento até 255; número e estado até 50; CEP até 10 |
| Senha | 8 a 72 caracteres (e até 72 bytes, que é o que o bcrypt lê), com maiúscula, minúscula, número e caractere especial |
| Telefone | 10 ou 11 dígitos, DDD de 11 a 99 (sem zero), sem todos os dígitos iguais; aceita máscara e `+55` |

CPF, telefone e matrícula aceitam só dígitos e a máscara (`.`, `-`, `(`, `)`, espaço, `+`): letras, emoji e outros símbolos
são recusados, não descartados. Latitude e longitude vão juntas ou nenhuma (`400 COORDENADAS_INCOMPLETAS`).

**Texto invisível.** Antes de validar, a API remove NUL (`\u0000`) e os caracteres de largura zero (U+200B a U+200D,
U+2060, U+FEFF) dos textos do corpo e da busca (menos de `password`, `newPassword`, `currentPassword` e `confirm*`). Um texto
só de invisíveis cai na regra de campo obrigatório. Corpo ausente, vazio ou `null` em `POST`/`PATCH` vale como `{}`
(cancelar sem corpo funciona).

**Endereço.** `address` (lista, detalhe, relatório, CSV e despacho) junta o endereço estruturado com o ponto de referência:
`Rua X, 12 - Bairro - Cidade (ref.: perto do mercado)`.

**CORS.** A API libera `GET`, `HEAD`, `POST`, `PATCH`, `DELETE` e `OPTIONS` para as origens de `CORS_ORIGINS`.

**Relatório.** `status` inexistente responde `400`; `from` e `to` aceitam `AAAA-MM-DD` (data que existe, ano de 1900 a 2100)
ou data e hora ISO, senão `400 DATA_INVALIDA`. No CSV, a data sai como `dd/MM/yyyy HH:mm` no horário de Mato Grosso
(`America/Cuiaba`).

## Situações da ocorrência

`REGISTRADO` (aguardando despacho) → `ATENDENDO` (despachada, em atendimento) →
`FINALIZADO` (encerrada). Saídas: `CANCELADA` e `DUPLICADA`. Uma ocorrência
`FINALIZADO` pode ser reaberta. O trote encerra a ocorrência e fica marcado;
desmarcar o trote a reabre. Uma duplicada só pode apontar para uma original
aberta (`REGISTRADO` ou `ATENDENDO`, que não seja trote nem duplicada).

## Modelo de dados

| Modelo | Responsabilidade |
|---|---|
| `User` | Cidadão ou militar, com ativo e aceite dos termos |
| `Master` | Dados funcionais do militar (matrícula, cargo, permissão de administrar) |
| `Occurrence` | Ocorrência (origem, vítimas, encerramento, cancelamento, duplicidade) |
| `IncidentResponse` | Atendimento despachado, com os marcos de saída, local, hospital e retorno |
| `IncidentResponseVehicle` | Viaturas empenhadas no atendimento (N:N) |
| `Vehicle` | Frota: prefixo, placa, situação (`DISPONIVEL`, `EM_ATENDIMENTO`, `MANUTENCAO`) e ativa |
| `Status` | Histórico tipado do atendimento (despacho, marcos, observações, encerramento...) |

## Decisões de projeto

**Login sem enumeração de usuários.** E-mail inexistente, senha errada, usuário
inativo e cidadão tentando entrar no painel recebem **a mesma resposta e o mesmo
status**, e a API gasta o mesmo tempo nos quatro casos. Revelar qual falhou
permitiria descobrir quais e-mails existem na base.

**Identidade só pelo token.** Era possível ler os dados de todos os cidadãos
sabendo apenas o e-mail de um militar. Agora toda rota protegida exige token
válido e o perfil certo.

**Regras de negócio no servidor.** Viatura ocupada, ocorrência já despachada,
marcos fora de ordem e período inválido são recusados pela API, não pela tela. O
despacho é uma transação com atualização condicional: dois atendentes
despachando a mesma ocorrência ao mesmo tempo, só um consegue, e nada fica pela
metade.

**Concorrência.** As ações que mudam o estado da ocorrência são condicionais (`UPDATE ... WHERE` no estado esperado,
ou linha travada com `SELECT ... FOR UPDATE` em ordem de id) e respondem `409` quando outra pessoa chegou antes:
duplicada cruzada (A de B e B de A), trote x cancelamento, marcos e pedidos de cancelamento repetidos, edição de viatura
x despacho. O cadastro de ocorrência usa um bloqueio consultivo por usuário (`pg_advisory_xact_lock`) em volta da
verificação de "toque repetido" e da gravação, e a mudança de perfil ou de ativação dos administradores é serializada para
nunca zerar os administradores ativos.

**Cadastro sem enumeração.** Como o login, o cadastro do cidadão não confirma dados de outra pessoa: e-mail, CPF ou
telefone repetidos (inclusive na corrida do índice único) recebem a mesma resposta `409 CADASTRO_NAO_CONCLUIDO`. A
recuperação de senha responde logo depois de consultar o e-mail e faz o resto (intervalo, código, envio) depois da
resposta, para o tempo não revelar se a conta existe.

**Sessões e senha.** Trocar a senha (pelo usuário, pelo código do e-mail ou pelo administrador) derruba as sessões
abertas antes da troca.

**Duplicidade entre solicitantes.** Mesmo tipo, dentro do raio e da janela de
tempo configurados, ou o mesmo endereço quando não há coordenadas. O cidadão é
avisado e decide; o atendente vê a suspeita e confirma.

**Trilha de auditoria.** Data e usuário de inclusão são imutáveis; alterações
posteriores gravam em campos próprios, e cada ação do atendimento vira um
registro tipado no histórico.

**Sem dados pessoais nos logs.** O log do Prisma não imprime consultas, o log
HTTP não registra corpo nem o cabeçalho `Authorization`, e o CSV do relatório
neutraliza fórmulas.

**Coordenadas como `Float`**, permitindo cálculo de distância e ordenação por
proximidade diretamente no banco.

## Documentação adicional

- [Comandos do Prisma](docs/prisma.md)

## Projeto completo

| Camada | Repositório |
|---|---|
| App mobile | [APP-CBM-CAMPO-VERDE](https://github.com/HumbertoQueiroz/APP-CBM-CAMPO-VERDE) |
| API | este repositório |
| Painel web | [AppCbmWeb](https://github.com/HumbertoQueiroz/AppCbmWeb) |
