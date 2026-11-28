## Diagrams

```mermaid
flowchart LR
  Plan --> Build --> Test --> Ship
```

A diagram with a syntax error:

```mermaid
flowchart TD
  A -->> -->
  this is not mermaid ((
```
