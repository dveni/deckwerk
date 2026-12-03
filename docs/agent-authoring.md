# HTML slide authoring

`inspect --html` creates a complete authoring page. Save it under `edit/`, edit
its slide `<section>` elements, and save/apply it. With DeckWerk open the watcher
compiles it; offline use `slide-agent apply . --html edit/work.html`.

## Compact inspection

Use these when you need to understand a slide without creating an editable page:

    slide-agent context . --around 9
    slide-agent inspect . --slide 9 --elements-only
    slide-agent inspect . --slide 9 --html-body

`--html-body` is read-only and intentionally has no scope marker. Do not apply
it. Use full `--html` only when you will change native slide objects.

## Discover the native authoring recipes

Use `slide-agent capabilities [ids...]` locally or `./deck capabilities [ids...]`
in a hosted mirror. With no IDs it lists the catalog; pass space-separated IDs to
get only the relevant recipes. Look these up before writing custom JavaScript or
CSS to simulate a feature that DeckWerk can already present natively.

Without either CLI, query the same catalog on the DeckWerk server you're
authoring for (using that server's normal access, e.g. through Tailscale Serve):

```sh
curl -fsS "$DECKWERK_ORIGIN/api/capabilities"
curl -fsS --get --data-urlencode 'only=builds,video-compare' "$DECKWERK_ORIGIN/api/capabilities"
```

`DECKWERK_ORIGIN` is the server origin (scheme and host, plus port if needed).
The read-only `GET` needs no deck ID or bridge session. It returns JSON with
`howToUse` and `capabilities`; unknown IDs do not match (an all-unknown filter
returns `[]` in `capabilities`). Recipes contain native `elements`, optional
`timeline` and `slide` fields, and authoring notes. Use the running server's
response, not a catalog copied into an agent's instructions: versions can differ.
Unlike the local CLI, the HTTP response does not include local artifact paths.

## Structural editing

- Edit an id-bearing section to replace its slide.
- Add an id-less `<section class="slide">` to insert a slide.
- Remove an exported section to delete its slide.
- Reorder complete sections to reorder the governed slides.
- Use `slide-agent new` for an add-only page; never copy scoped authoring HTML.
- When duplicating, remove the copied `data-slide-id`, child element/lineage ids,
  and duplicated SVG marker ids.

Every apply reports `changes.replaced`, `inserted`, `deleted`, and `moved`.
Unexpected deletion means stop and undo before another save.

## Native media comparisons

For two aligned images or videos, run `slide-agent capabilities checkerboard`
for the native checkerboard. Put `data-compare="checkerboard"` on the upper
layer only, with optional `data-checker-size` (slide pixels) and
`data-checker-invert`. Keep both layers in the same box; the presentation
controls don't change the saved defaults. Don't recreate the overlay as a web
element unless the comparison needs additional application-specific controls.

For a draggable wipe with a visible, keyboard-accessible position slider, run
`slide-agent capabilities wipe-slider`. Use the same two-layer arrangement
with `data-compare="wipe" data-wipe="0.35" data-wipe-slider="true"` on the
upper layer. The slider moves the divider, not the clips' playback time.

## Native objects

Use semantic HTML, flexbox/grid, role classes, and normal media tags. Real lists
use `<ul>/<ol>`, math uses `$…$` or `$$…$$` (write `<` inside it as `&lt;` or
`\lt`; mark a term `\step{2}{…}` to build or pulse it, and pair two equations with `data-morph` to move them glyph by glyph), overflow-prone text can use
`data-autofit="true"`, and tables use semantic table markup. Put reusable styles
in `theme.css`; file-local `<style>` rules do not remain as the deck stylesheet.

Import images/video with `slide-agent asset import` and use the exact returned
path. For builds, Morph, crops, masks, media frames, trim, shapes, flips, and
slide backgrounds, request only the matching named recipe:

    slide-agent capabilities builds morph morph-target
    slide-agent capabilities equation-builds equation-morph equation-morph-target
    slide-agent capabilities image crop mask media-frame video shapes flip
    slide-agent capabilities video-compare
    slide-agent capabilities code-block
    slide-agent capabilities text-roles lists auto-fit latex background background-image
    slide-agent capabilities comments web-element html-element

## Native animations and timed navigation

Query these recipe IDs with either CLI above or the hosted catalog:

| Recipe ID | When to use it | Authoring HTML |
| --- | --- | --- |
| `motion-paths` | Translate objects on one clock, with optional acceleration/deceleration. | Timeline action `type: "motion"` with `motion.from`/`motion.to` offsets from authored positions, `duration` in ms and optional `targets`. |
| `group-fade` | Fade overlapping siblings as one composited entrance. | `data-build="click" data-build-effect="dissolve" data-build-duration="1000"` on the primary object only; timeline `appear` entry with `targets` including it. Keep those siblings contiguous in paint order. |
| `directional-wipe` | Reveal from an object's own edge, even when rotated. Not the before/after comparison. | `data-build="click" data-build-effect="wipe" data-build-duration="900"` on the primary object; timeline `direction` (`down`, `up`, `left`, `right`). |
| `paragraph-milestones` | Interleave list/paragraph reveals with other builds. | `data-element="text" data-build="click"` on one text box; timeline `appear` entries with zero-based `paragraph` milestones (`2` reveals the first three). |
| `video-timeline` | Seek once to source seconds, play/pause on cue, or click the clip to toggle without advancing. | `<video data-autoplay="false" …>` when waiting for a play cue; timeline `seek`, `play`, `pause`, and `togglePause` with `objectClick` and `ref` naming the clicked object. |
| `timed-navigation` | Advance automatically after the last build settles and the dwell elapses. | On `<section>`, `data-auto-advance-ms="2000"`; `data-click-advance="false"` blocks manual advance **out** of the slide, not the builds on it. |

Copy the recipe's timeline array into a `<script type="application/deckwerk-timeline">`
block inside the slide's `<section>` and match `action.target`, `action.targets`
and any `trigger.ref` to the objects' `data-element-id` values. Keep all IDs unique
in the deck. Attributes set the first appearance's trigger, effect and duration;
the timeline block carries anything the attributes cannot say. Do not remove a
primary object's `data-build` just because its appearance is also in the block.
Motion and video commands themselves do not require `data-build`.

From a source checkout, `npm run build:reference` generates
`decks/agent-reference/` from the same recipes. The `authoring/<id>.html` files
are sections you can paste into a fresh add-only page; substitute your imported
asset paths and change object/timeline IDs if they already exist. Edit or drop
the recipe's speaker notes when adapting the example. `html/<id>.html` is
rendered markup for inspection, not the authoring source. Validate and export
your slide again, then play it through: a still image cannot check build order,
video commands, or dwell.

## When adding an agent-facing feature

In the same PR, add or extend its recipe in `src/shared/capabilities.ts` with a
working native example and exact authoring syntax; link it from this guide and
add an authoring round-trip and playback regression for the behavior. Rebuild
the reference deck to verify the example; do not commit generated output or use
live-deck content as a fixture.

Edit speaker notes in `notes.md`. Sections are separated by a line containing
only `---`; keep each generated slide-id anchor with its note.
