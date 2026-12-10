# Comece aqui: aparelho já gravado com o desk

Guia para quem recebeu uma GeekMagic SmallTV-Ultra já com o firmware
**geekmagic-desk** gravado. São duas partes:

- **o aparelho**, configurado pela página dele no navegador;
- **o Hub** (`hub/`), um programa em Node que roda no seu computador. Ele leva
  ao aparelho as suas sessões de IA, os pedidos de aprovação, os limites de
  uso, o PC, a agenda e as cotações.

O aparelho não guarda senha nem cookie de conta nenhuma: tudo o que é seu passa
pelo Hub.

> **Não use as imagens do glimmer** (`github.com/Avinava/glimmer/releases`).
> Elas instalam o projeto original e apagam o desk. Gravar e atualizar:
> [FLASHING.md](../FLASHING.md).

## 1. Achar o aparelho

- O aparelho entra no Wi-Fi sozinho. A página fica em `http://desk.local/`.
- Se esse nome não abrir, use o IP do aparelho. A tela **Info**, na rotação,
  mostra o IP; o roteador também mostra.
- Se ele perder a rede, aparece na tela o Wi-Fi aberto `desk-setup`. Conecte o
  celular nele e abra `http://192.168.4.1/`, aba **Wi-Fi**.

## 2. Parear o navegador

A página pede o pareamento na primeira vez (**Pair this browser**):

1. Clique para pedir o código.
2. Quatro dígitos aparecem na tela do aparelho por alguns minutos.
3. Digite o código na página.

O navegador guarda o token do aparelho. Errar o código várias vezes bloqueia o
pareamento por alguns minutos.

## 3. Configurar o aparelho

| Aba | O que ajustar |
|---|---|
| **Place & time** | Seu nome, fuso horário, cidade do clima (busca por nome) e unidade. Sem cidade, Weather e Forecast não aparecem. |
| **Screen** | Telas da rotação e o tempo de cada uma, brilho, 12/24 h, modo noite. **Home style**: Info, Pet ou Relógio (relógio grande com ícone do clima, duas barras e o astronauta). Tipo do pet ("Astronaut" é o da GeekMagic). Lista da tela Market. |
| **Rotina** | Foco/pomodoro, timer, recado, modo reunião e contagem regressiva (também pelo Hub, seção 5). |
| **Agents** | O que está na tela agora, se aprovações seguram a tela, e o token do aparelho. Apagar o token cria outro e desfaz todos os pareamentos. |
| **Accounts** | Qual número do Claude fica grande (5 h ou semana), intervalo do clima e aviso de queda do Claude/OpenAI. Não há chave para colar: os limites vêm do Hub. |
| **Device** | Atualização de firmware, backup da configuração, reiniciar. |

O **backup** da aba Device contém a senha do Wi-Fi e o token do aparelho.
Guarde-o como senha.

## 4. Instalar o Hub no computador

Precisa do **Node.js 20 ou mais novo**; o Node 22.5+ também lê o gasto do
OpenCode. O Hub não tem dependências: basta ter a pasta do projeto.

```powershell
node hub/desk-hub.mjs pair desk.local      # ou o IP; digite o código da tela
node hub/desk-hub.mjs install all          # hooks do Claude Code, Codex, agy, Gemini e OpenCode instalados
node hub/desk-hub.mjs status               # confere a ligação com o aparelho
node hub/desk-hub.mjs test claude          # cartão de teste na tela, some em 5 s
```

- O `install` faz backup (`.bak`) de cada configuração que altera. O
  `uninstall` tira só o que o Hub pôs.
- O serviço do Hub (`serve`) sobe sozinho quando uma IA dispara um hook. Para
  ter limites, PC, agenda e cotações mesmo sem IA rodando, suba-o no logon
  (receita em [hub/README.md](../hub/README.md), seção `/ingest`).
- **Limites de uso**:
  - Claude: lidos do Claude Code instalado e logado.
  - Codex: lidos dos logs em `~/.codex/sessions`.
  - agy: lidos do `agy`.
  - Sem a ferramenta, a linha dela não aparece. Para enviar na hora:
    `node hub/desk-hub.mjs limits --send`.
- **Opcionais** em `%APPDATA%\desk-hub\config.json` (no macOS/Linux,
  `~/.config/desk-hub/config.json`):
  - `ics_url`: link privado da agenda.
  - `brapi_token` e `finnhub_token`: cotações.
  - `feeds`: desliga telas uma a uma.

  Os detalhes estão no [hub/README.md](../hub/README.md).
- A tela **Workers** lê logs de workers em `C:\Projetos\*-wt`. Se você não
  usa isso, ela simplesmente não aparece.

Se a tela mostrar **PAIR THE HUB**, o Hub ainda não mandou nada desde que o
aparelho ligou. Rode o `pair`, ou confira o `status`.

## 5. Uso no dia a dia

```powershell
node hub/desk-hub.mjs foco 25 "deep work"
node hub/desk-hub.mjs recado "Volto em 10 min"
node hub/desk-hub.mjs reuniao on
node hub/desk-hub.mjs notify agy "Qual nome uso para a branch?"
```

Lista completa de comandos: [hub/README.md](../hub/README.md). Nada é aprovado
pela tela: as aprovações continuam no terminal, e o cartão some quando você
responde.

O Hub nunca manda ao aparelho prompts, respostas, saídas de ferramentas nem
caminhos completos. Vai só o nome da pasta do projeto, o nome da ferramenta e
o estado.

## 6. Atualizar o firmware

1. Baixe o `firmware.bin` da release
   [`latest`](https://github.com/Yared98/geekmagic-desk/releases/tag/latest)
   (ou compile com `pio run -e nodemcuv2`).
2. Grave **só o firmware**, pela aba **Device** ou pelo terminal (comandos
   para macOS, Linux e Windows em
   [FLASHING.md, Atualizar um desk](../FLASHING.md#atualizar-um-desk)).

Gravar só o firmware mantém a configuração e as imagens.

**Não grave o filesystem (`littlefs.bin`) sem necessidade.** Ele apaga:

- a configuração e o token (página e Hub precisam parear de novo; se não
  houver rede salva, o aparelho abre o `desk-setup`);
- as fontes e imagens da GeekMagic (relógio grande, ícones do clima,
  astronauta). Elas não estão no repositório, e sem elas as telas usam o
  desenho próprio do desk.

Se precisar gravar o filesystem, veja o [FLASHING.md](../FLASHING.md), ou a
receita que embute a configuração, na seção *Flashing* do [CLAUDE.md](../CLAUDE.md).

## 7. Voltar ao firmware de fábrica

Grave o `.bin` de fábrica da GeekMagic pelo `/update` (aba **Device**). O
aparelho volta como novo, com o Wi-Fi de configuração da GeekMagic. Como a
migração foi feita está em [tools/bridge/README.md](../tools/bridge/README.md).
