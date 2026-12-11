# Marbler

**Ink marbling in your browser.** Drop ink on a virtual bath, comb it into patterns, and pull a print.

![Teal, copper and cream ink curling into wave shapes](docs/images/teal-copper-swirls.jpg)

**Demo:** [marbler.corporateshill.com](https://marbler.corporateshill.com) · **[How it works](how-it-works.html)** · **[Roadmap](ROADMAP.md)** · **[Sources](BIBLIOGRAPHY.md)**

| | | |
|---|---|---|
| ![Hearts among dots on navy](docs/images/hearts-on-navy.jpg) | ![Rows of blue and gold zigzags](docs/images/blue-gold-zigzag.jpg) | ![Green and gold chevrons](docs/images/green-chevrons.jpg) |
| ![Pink, green and gold feathering](docs/images/pink-feathers.jpg) | ![Ringed targets on black](docs/images/targets-on-black.jpg) | ![Violet ink dragged through dots](docs/images/violet-swirls.jpg) |

## Try it

You need [Node](https://nodejs.org). Build the editor once, then start the local server:

    cd app && npm install && npm run build && cd ..
    node server.mjs

Then open http://127.0.0.1:8000. The original editor is kept, as it was, at http://127.0.0.1:8000/classic/; it needs no build.

## What it does

- **Five simulators (three artistic, two rigorous):** from the accelerated closed-form maths (**Classic**), screened-pressure films (**Film**), and a moving bath (**Wake**), to exact area-preserving backward characteristic maps on CPU/WebGL2 (**Mapped Flow**) and a multi-species surfactant PDE (**Marangoni Film**). All five take the same tools and scripts and support straight, brick, and half-drop repeats.
- **Real marbling tools:** drops, heart drops, a broom-straw flick, spray, stripes, rakes (straight, drawn freehand, or across the whole tank), combs, stylus, stir, jiggle, vortex and air, plus an eraser, Heart strike and freezing chosen ink in place. Text and Image print letters or a jpg/png (reduced to at most ten inks, in cells) as ink that every later tool moves. Clear comes as gall water (real holes), white, or a translucent tint, and the + swatch takes any colour.
- **Stone and vein marbling:** Keep cells separate leaves a hairline of bare bath where drops meet, even of one colour, as on real stone sheets; rising ox gall lets each colour open inside the last; squeezed ink darkens; and Cut hairline ink can be turned off to keep every combed thread.
- **Traditional patterns:** names in English, Turkish, German and Japanese, checked definitions with sources, real sheets that are free to reuse, and a Make this example for many of them (stone, Stormont, Gloster, Shell, Antique spot, Italian vein, Get-gel, Nonpareil, Chevron, Ebru, Taraklı, Hatip).
- **Seamless repeats:** make the tank a tile, straight, brick or half-drop, and exports join up.
- **Prints:** PNG, SVG, a 3000 pixel print, and a simulated paper pull.
- **Scripts:** every pattern can be a short script, your hand session can be copied into one, and a script can play on top of ink already in the tank.

| Simulator | The idea |
|---|---|
| Classic | Accelerated closed-form maps, after pst-marble. Each drop pushes everything. |
| Film | Ink carries pressure and water doesn't, with bounded torus room equilibrium. |
| Wake | Film in a bath that keeps moving, with automatic background drawing on busy tanks. |
| Mapped Flow | Backward characteristic maps ($\Phi^{-1}_t$) with symplectic integration, zero resampling blur, and CPU/WebGL2 parity. |
| Marangoni Film | Multi-species surfactant porous-medium / Volmer PDE with sharp fronts, exact mass conservation, and rising-gall veins. |

[How it works](how-it-works.html) explains all of it in one place: the maths, every tool, and every script command. It's also linked from the app.

## Scripts

```js
const { bath: water, inks } = palette('Lapis & Gilt');
bath({ color: water });
tile({ on: true });
fillDots({ count: 80, colors: inks, gap: 0.6 });
settle();
hearts({ angle: 0 }); // points down, as heartDrop
```

Scripts are real JavaScript that runs in the page, so only run ones you trust.

## The assistant (optional)

The assistant writes and edits scripts from a description. It needs an OpenAI API key and runs on your own computer only:

1. Put `OPENAI_API_KEY=...` in a file called `.env.local`, in the folder above this one.
2. Run `node server.mjs`.

The key stays in that local server and never reaches the browser. It's worth using a separate key with a monthly spend limit. **Don't host `server.mjs` publicly:** it has no login or rate limit, so strangers could spend your key.

## Host your own demo

    npm install
    (cd app && npm install)
    npm run build

This writes a static site to `dist/`: the editor at the top, the classic editor in `classic/`, and How it works. The assistant's script writing and the timing recorder are left out, and any static host can serve it. `wrangler.jsonc` sets it up for Cloudflare (`npm run deploy`), and `vercel.json` for Vercel; both hosts get the same security headers, written into `dist/_headers` for Cloudflare. `npm run preview` serves the build locally with those same headers.

## Develop

    node --test *.test.mjs

Every example also has a reference picture in `golden/`. `node scripts/golden.mjs` runs each example headless (seed 1, a fixed number of steps) and compares it with its reference by structure, colour areas and line length. It flags the ones that changed a lot, rather than failing them, and writes `golden-out/report.html` with the reference, the new render and the changed pixels side by side. Film and Wake examples take a minute or more each, so run it before a merge or overnight, not on every save. When a change was meant, refresh that example's reference on purpose: `node scripts/golden.mjs --refresh --only "Feather plumes"`.

The editor is React, Tailwind and Vite, in `app/`: `npm run dev` there serves it with live reloading, `npm test` checks that nothing from the classic page was left behind, and `npm run storybook` shows every part on its own. `app/README.md` explains how to add a tool, setting, menu action or panel. The simulators and the classic page need no build: `node server.mjs` serves them as they are. Where to look:

| Files | What's there |
|---|---|
| `engine.js` | Classic, the timeline, and everything the simulators share |
| `film.js`, `wake.js`, `drawworker.js` | Film and Wake (with background worker rendering) |
| `mapped.js`, `mappedgl.js` | Mapped Flow (characteristic-map engine, CPU and WebGL2) |
| `marangoni.js` | Marangoni Film (surfactant porous-medium / Volmer PDE) |
| `seam.js` | Keep cells separate: periodic adjacency and miter-safe seams |
| `patterns.js`, `examples.js` | The traditional pattern catalogue and the example scripts |
| `tile.js` | The maths of repeating tanks (straight, brick, half-drop) |
| `models.js` | The 5-model simulator list and backward-compatible ID aliases |
| `api.js` | Every script command. The assistant's instructions and the reference on the How it works page are generated from it |
| `tools.js`, `info.js` | The sidebar tools and the text behind each (i) |
| `controller.js`, `tankview.js`, `pageactions.js` | The tank's controller, its view, and page actions (saves, prints, exports), shared by both editors |
| `app/` | The editor |
| `classic/` | The original editor, kept as it was |
| `server.mjs` | The local server and the assistant |
| `scripts/golden.mjs`, `golden/` | The examples' review against reference pictures |

## License

[Apache 2.0](LICENSE), so you can use it commercially as long as you keep the notices.

Marbler began as a modified JavaScript reimplementation of [pst-marble](https://ctan.org/pkg/pst-marble) by Aubrey Jaffer (LPPL 1.3c), and part of its code is still derived from that package, under conditions that apply if you reuse it. Its authors don't support Marbler. [`NOTICE`](NOTICE) has the details, and [`BIBLIOGRAPHY.md`](BIBLIOGRAPHY.md) lists every source.

By Ilse Funkhouser, written with [Claude](https://claude.com/claude-code).
