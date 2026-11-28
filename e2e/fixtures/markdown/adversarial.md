## Hostile text

<script>window.__amHostile = (window.__amHostile ?? 0) + 1;</script>

<img src=x onerror="window.__amHostile = (window.__amHostile ?? 0) + 1">

<iframe src="https://example.com/frame"></iframe>

<style>body { display: none !important; }</style>

<svg onload="window.__amHostile = (window.__amHostile ?? 0) + 1"><circle r="4"></circle></svg>

<a href="javascript:alert(1)" onclick="alert(1)">raw anchor</a>

[a javascript link](javascript:alert(1))

[a data link](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)

![a data image](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+)

```mermaid
%%{init: {"securityLevel": "loose", "theme": "dark"}}%%
flowchart TD
  A["<b onmouseover=alert(1)>html label</b>"] --> B
  click A call alert()
  click B href "javascript:alert(1)"
```

Raw HTML that would fetch (every URL is the closed loopback discard port, so an attempt shows as a request):

<svg><image href="http://127.0.0.1:9/raw-svg-image.png" width="8" height="8"></image></svg>

<input type="image" src="http://127.0.0.1:9/raw-input-image.png" alt="x">

<video poster="http://127.0.0.1:9/raw-video-poster.png"></video>

<picture><source srcset="http://127.0.0.1:9/raw-picture-source.png"><img src="http://127.0.0.1:9/raw-picture-img.png" alt="x"></picture>

<span style="background: url(http://127.0.0.1:9/raw-style-url.png)">styled</span>

Benign control diagrams: each MUST render (an all-refused run proves nothing). Every one carries "amcontrol":

```mermaid
flowchart LR
  C1[amcontrol one] --> C2[amcontrol two]
```

```mermaid
sequenceDiagram
  participant amcontrolA
  participant amcontrolB
  amcontrolA->>amcontrolB: hello
```

```mermaid
classDiagram
  class AmcontrolShape {
    +area() number
  }
  AmcontrolShape <|-- AmcontrolSquare
```

```mermaid
quadrantChart
  title amcontrol quadrant
  x-axis Low --> High
  y-axis Low --> High
  amcontrolpoint: [0.4, 0.7]
```

```mermaid
flowchart TD
  U["Upload image (png)"] --> D[amcontrol done]
```

Mermaid cases, one fence each (review Focus 1 and T2's probe payloads):

```mermaid
flowchart TD
  A["<img src='http://127.0.0.1:9/mermaid-label-img.png'>"] --> B
```

```mermaid
flowchart TD
  B@{ img: "http://127.0.0.1:9/mermaid-img-shape.png", label: "image shape", pos: "t", h: 40 }
```

```mermaid
flowchart TD
  A --> B
  click A "https://example.com/plain-url-click"
  click B href "http://127.0.0.1:9/mermaid-click" _blank
```

```mermaid
flowchart TD
  A["<svg><image href='http://127.0.0.1:9/mermaid-svg-image.png'></image></svg>"] --> B["<input type='image' src='http://127.0.0.1:9/mermaid-input.png'>"]
  C["<video poster='http://127.0.0.1:9/mermaid-video.png'></video>"] --> D["<picture><source srcset='http://127.0.0.1:9/mermaid-picture.png'></picture>"]
```

```mermaid
flowchart TD
  A["<span style='background:u\72l(http://127.0.0.1:9/mermaid-escaped-label.png)'>escaped</span>"] --> B
```

```mermaid
flowchart TD
  A --> B
  style A fill:url(http://127.0.0.1:9/mermaid-style-url.png)
```

```mermaid
flowchart TD
  A --> B
  style B background:\75 rl(http://127.0.0.1:9/mermaid-style-escaped.png)
```

```mermaid
flowchart TD
  C["<span style='background:image-set(url(http://127.0.0.1:9/mermaid-image-set.png) 1x)'>set</span>"] --> D
```

```mermaid
%%{init: {"themeCSS": "@import url(http://127.0.0.1:9/mermaid-themecss.css);"}}%%
flowchart TD
  A --> B
```

```mermaid
%%{init: {"securityLevel": "loose"}}%%
flowchart TD
  A["<b onmouseover=alert(1)>loose</b>"] --> B
```

```mermaid
%%{init: {"themeCSS": "@import url(http://127.0.0.1:9/mermaid-json-escaped.css);"}}%%
flowchart TD
  A --> B
```

```mermaid
---
config:
  securityLevel: loose
  themeCSS: "@import url(http://127.0.0.1:9/mermaid-front-matter.css);"
---
flowchart TD
  A --> B
```

```mermaid
quadrantChart
  title Escaped url point
  x-axis Low --> High
  y-axis Low --> High
  Point A: [0.3, 0.6] color: u\72l(http://127.0.0.1:9/mermaid-quadrant.png)
```

Math links: $\href{javascript:alert(1)}{x}$ and $\htmlClass{x}{y}$ and $\url{javascript:alert(1)}$.

A macro bomb: $\def\a{\a\a}\a$

A footnote that tries to take the app root's id[^root].

- level 1
  - level 2
    - level 3
      - level 4
        - level 5
          - level 6
            - level 7
              - level 8
                - level 9
                  - level 10
                    - level 11
                      - level 12
                        - level 13
                          - level 14
                            - level 15
                              - level 16
                                - level 17
                                  - level 18
                                    - level 19
                                      - level 20
                                        - level 21
                                          - level 22
                                            - level 23
                                              - level 24
                                                - level 25
                                                  - level 26
                                                    - level 27
                                                      - level 28
                                                        - level 29
                                                          - level 30
                                                            - level 31
                                                              - level 32
                                                                - level 33
                                                                  - level 34
                                                                    - level 35
                                                                      - level 36
                                                                        - level 37
                                                                          - level 38
                                                                            - level 39
                                                                              - level 40
                                                                                - level 41
                                                                                  - level 42
                                                                                    - level 43
                                                                                      - level 44
                                                                                        - level 45
                                                                                          - level 46
                                                                                            - level 47
                                                                                              - level 48
                                                                                                - level 49
                                                                                                  - level 50

An oversized diagram (the corpus loader expands the marker line below to a 25 000-character source):

```mermaid
flowchart TD
%% am-e2e-oversize 25000 %%
```

[^root]: A footnote labelled root.
