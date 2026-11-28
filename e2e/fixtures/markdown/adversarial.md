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
