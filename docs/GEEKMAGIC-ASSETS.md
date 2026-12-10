# Arquivos de uso pessoal (data-local)

Gerados por `tools/genlocal.py` a partir das fontes e imagens da GeekMagic,
gravados em `data-local/` (fora do git, não redistribuir). A gravação copia por
cima de `data/`. Cada tela checa a existência no `draw()` e guarda o resultado;
sem o arquivo, a tela fica como era antes.

| Arquivo | Usado em | Sem o arquivo |
|---|---|---|
| `/fonts/AF80.vlw` (só `0-9` e `:`) | Weather (temperatura), Night (HH:MM), Focus (tempo), Home Relógio (hora) | VT323-86 / VT323 ou a fonte de hoje |
| `/fonts/AF40.vlw` (só `0-9` e `:`) | Pet (hora da plaquinha), Home Relógio (segundos) | VT323-44 |
| `/gm/w.dimg` (60×60, um quadro por ícone, `HomeClock::owmFrame`) | Weather (ícone), Home Relógio (ícone) | ícone 16×16 (Weather) ou 16×16 em 3× (Home Relógio) |
| `/gm/w30.dimg` (30×30, mesmos quadros) | Forecast (ícone de cada dia), Home com pet (ícone do clima) | ícone 16×16 (Forecast) ou 2× (Home com pet) |
| `/gm/th.dimg` (30×30, quadro 0 termômetro, 1 gota) | Weather (termômetro e gota com sensação e umidade) | sem a coluna da direita; desenho atual |
| `/gm/astro.dimg` (72×69, 20 quadros) | Home Relógio (canto), pet `Astronaut` (Pet, Home com pet, cartão "Your turn") | Home Relógio: pet em 2× no canto; pet `Astronaut`: pet padrão |

Notas:

- As imagens `.dimg` têm fundo preto. Com `bg` (painel), o preto vira a cor
  de fundo da linha ou do cartão (`Dimg::draw`, `HomeClock::nearBlack`).
- `<owm>` é o nome do ícone OpenWeatherMap (`HomeClock::owmIcon`, a partir do
  código WMO).
- AF80 e AF40 não têm espaço nem sinal de menos: texto com outros caracteres
  usa a fonte de hoje.
