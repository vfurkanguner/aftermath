## Rich reply

A paragraph with **bold**, *italic*, ~~struck through~~ text, `inline code` and an autolink to https://example.com/rich-autolink in it.

| Left | Centre | Right |
| :--- | :----: | ----: |
| l1 | c1 | r1 |
| l2 | c2 | r2 |

- [x] A finished task
- [ ] An open task

1. First level
   - Second level
     - Third level
2. Back to the first level

A claim that needs a source[^1] and a second one[^2].

> [!NOTE]
> A note for the reader.

> [!TIP]
> A helpful tip.

> [!IMPORTANT]
> Something important.

> [!WARNING]
> A warning about a risk.

> [!CAUTION]
> A caution about a dangerous step.

Inline math $E = mc^2$ sits in a sentence.

$$
\int_0^1 x^2 \, dx = \frac{1}{3}
$$

```mermaid
flowchart TD
  A[Start] --> B{Ready?}
  B -->|yes| C[Ship]
  B -->|no| D[Fix]
  D --> B
```

```mermaid
sequenceDiagram
  participant U as User
  participant A as Agent
  U->>A: Ask
  A-->>U: Answer
```

```ts
export const answer = (x: number): number => x * 2;
```

[^1]: The first footnote.
[^2]: The second footnote.
