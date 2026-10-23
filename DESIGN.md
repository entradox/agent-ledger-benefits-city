# benefits-city — Design

> Written 2026-10-23 from `public/assets/site.css`, per `rules/project-context-files.md`. The
> stylesheet is authoritative; if it and this file disagree, fix this file. `rules/design-system-standard.md`
> applies where the CSS is silent.

## Surfaces

| Surface | Where | Reader |
|---|---|---|
| Server-rendered site | `src/site.ts` + `public/assets/site.css` | a person comparing signup bonuses |
| `/agents` docs page | `src/seo-pages.ts` / `site.ts` | an agent developer |
| `llms.txt` + OpenAPI | `public/llms.txt` | an agent |
| CLI JSON output | `src/cli.ts` | an operator piping to `jq` |

The site and the agent surfaces must describe the same thing in the same words — that parity is
the product.

## Tokens

`:root` in `public/assets/site.css`:

| Role | Value |
|---|---|
| Ground | `#FAFAF8` |
| Warm ground | `#F4F4F2` |
| Soft ground | `#F1EFE9` |
| Card | `#ffffff` |
| Ink | `#1B1B18` |
| Muted | `#6E6E68` |
| Faint | `#71717A` |
| Line | `#E7E4D8` |
| Accent (primary action) | `#4F46E5` |
| Accent dark (hover) | `#4338CA` |
| Accent soft | `#ECECFF` |
| Mint (money / positive value) | `#6EE7A8`, soft `#E2F8EC`, deep `#166534` |
| Lavender | `#A5B4FC` |
| Dark panels | `#101013`, `#17171a` |
| Code panel | bg `#101013`, fg `#6EE7A8` |
| Warn | `#b45309`, soft `#fdf1e2` |
| Radius | `14px` |
| Sans | `-apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, …` |
| Mono | `ui-monospace, "SF Mono", SFMono-Regular, Menlo, …` |

## Type

- Body: system sans, `line-height 1.6`, base 16 px.
- Brand: 17 px / 700.
- `.wrap` max-width **1120 px**, 24 px gutters.
- **Money and any figure a reader compares uses `.mono`** — alignment matters more than elegance
  when scanning `$500` against `$300`.
- Mono is also the code/endpoint face (`--code-fg` on `--code-bg`).

## Color

Light, near-white ground with an indigo accent for actions and **mint as the money colour** (bonus
values, positive states). Warn is amber, never red — a bonus being expired is information, not an
error. Dark panels are used for code/endpoint blocks, not for hero decoration.

## Components

All in `site.ts` + `site.css`; re-use them:

| Component | Rule |
|---|---|
| Sticky nav with blur | `.nav`, `.nav-inner`, `.brand` |
| Bonus card | white, `--line` border, `--radius 14`, mono value |
| Filter/browse control | state + type filters, URL-driven so results are linkable |
| Stats strip | computed from `/api/stats`, never typed |
| Endpoint block | dark panel, mono, copyable |
| Changelog row | date + what changed, one line |

## Motion

`scroll-behavior: smooth` only. No entrance animations — a comparison page must be readable in the
first frame.

## Accessibility floor

- **Contrast:** `--ink` on `--bg` clears 14:1; `--muted` ~5:1 and never used for a bonus value.
- **Filter state is in the URL**, so a result is shareable and back-button correct.
- **Mono figures are text**, selectable and copyable.
- **No colour-only status**: expired / expiring-soon carry words (`Expires in 3 days`).
- **Keyboard:** nav and filters focus-visible; no hover-only reveal.
- **Print:** the detail page must print with the value and terms legible.

## Non-negotiables

1. **The money value is the loudest element on a card** — mint, mono, first.
2. **Every claim is linkable to the issuer's terms.** No bonus card without a source.
3. **The agent surfaces say exactly what the human page says.** Divergence is a bug in whichever
   lagged.
4. **No dark-pattern urgency.** "Expiring soon" carries the real date.
5. **One accent for action, one for money.** Do not introduce a third.

## Related

- `ARCHITECTURE.md` — the surfaces this design serves
- `public/assets/site.css` — the implementation
- `public/llms.txt` — the agent-facing copy
