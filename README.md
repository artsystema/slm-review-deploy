# SLM remote review for cPanel

This directory is a small PHP 8.2+ / MySQL remote-review application for the
GoDaddy Web Hosting (cPanel) account shown in the project discussion. It is a
separate deployment from the Windows monitor and receives data only through
the `review-sync` agent.

It is deliberately dependency-free: cPanel already provides PHP and MySQL,
and the service uses PDO rather than Composer or a long-running process.

The top of the page is the layer viewer on the right and a side column on the
left. The viewer's column is exactly as wide as its stage at full height
(`min(64vh, 700px)` times the session's image aspect, set on the grid as
`--stage-aspect`), so the frame fills the stage with no dark bands beside it;
the side column takes the rest, at least 360 px (320 px under 1280 px), and
a viewer squeezed by that minimum shrinks its stage in proportion rather than
letterbox. The notice sits directly below the viewer. The side column holds the
**3D preview** card and the selected-layer card, whose left part is the always-visible **Live
chamber** camera, flush with the card's edges and as tall as the card, with
the layer's verdict on its right. The 3D stage fills the space above the
selected layer and uses a 4:3 aspect ratio on phones. The 3D toolbar, layer
tabs and layer zoom bar share a 36 px height with 28 px controls. Where the side
column is too narrow for the verdict and the camera side by side (under
`--side-stack-below`, 576 px -- it depends on the screen's height as well as
its width, so `review.js` measures it), the selected-layer card spans the page
under both columns instead. On phones (760 px and under) the cards stack:
selected layer with the camera across its top (a phone is mostly a glance at
the machine), viewer, notice, 3D preview. Stat tiles temporarily show only
the label and value. Their detail text remains available on hover.
The final label and value in Technical details have no bottom divider.
When dark curve drove the verdict and the recorded recovery has no matching
current curve, the tile labels the held episode and omits the unrelated length.
The camera is a 4:3 picture with a one-line heading and no frame or margin of
its own, a hairline dividing it from the verdict: a status pill
(connecting, live, starting, idle, paused, offline, stale) and the picture
with no player controls. The reported resolution, frame rate and time of the
last uploaded segment sit in the heading beside the LIVE CHAMBER label, and
are blank while there is no picture. The relay player posts
`slm-chamber-video` messages (state, size, FPS, segment time) to the page,
which checks their origin against `chamber_stream_url` and shows the state in
the reviewer's language; three missed 5-second reports turn the pill to
*stale*. The page answers the player's `ready` with `slm-chamber-host`, which
tells the player to hide its own English caption. A player uploaded before this change keeps
its own caption and the pill only says *connected*.
It is unconfigured until private `config.php` sets `chamber_stream_url` to
`https://chamber.artsystema.com/chamber/player.html` and stores a separate
`chamber_access_secret`. A reviewer already authenticated by cPanel Directory
Privacy opens the page without a second password: PHP issues a short-lived
handoff, and the relay sets its own scoped HTTP-only viewer cookie. The iframe
loads automatically in a visible browser tab and unloads when the tab is
hidden. Showing the tab again requests a fresh grant. Temporary access failures
retry with bounded backoff. The enlarge button, bottom-right so it stays clear
of the counter burned into the picture, opens an in-page lightbox using the
same iframe, without a second grant. The PHP host does not ingest or serve video. See
[remote chamber video plan](../docs/remote-chamber-stream-plan.md).

## Security gate

**Do not deploy or configure the sync agent until the chosen hostname has a
valid, trusted HTTPS certificate.** The screenshot supplied for this project
shows an expired certificate. The sync agent rejects plain HTTP by default.

Before exposing the site, protect its directory or dedicated subdomain with
cPanel **Directory Privacy**. That password protection covers the browser
viewer and all API routes; the sync agent sends those Basic Auth credentials
from its own environment. The ingest endpoint additionally requires its own
long random bearer token. Do not put either credential in JavaScript, source
control, or the monitor's settings.

The layer viewer and ingest path keep the monitor's published result immutable.
The selected layer's CV assessment section in the main viewer stores operator decisions in the remote database;
it does not control the printer, change local analysis, acknowledge incidents,
or treat remote availability as an operating signal.

## Requirements

- GoDaddy Web Hosting (cPanel) with PHP **8.2 or newer**, PDO MySQL, and
  writable private account storage.
- MySQL 5.6+ or MariaDB 10.6+.
- A dedicated MySQL database and least-privilege database user.
- A dedicated review hostname or protected subdirectory with valid HTTPS.

GoDaddy's current cPanel documentation lists PHP 8.2, 8.3 and 8.4 and MySQL /
MariaDB availability. Confirm the active PHP version in the hosting dashboard
before deployment; do not use PHP versions in extended support.

## Install on cPanel

Use a dedicated hostname such as `review.example.com` where possible. These
paths are examples only; substitute the cPanel account's actual home path.

1. In **SSL/TLS Status**, run AutoSSL or install a trusted certificate and
   verify `https://review.example.com` in a browser without a warning.
2. In **MySQL Database Wizard**, create a database and a dedicated runtime
   user. Grant the runtime user only `SELECT`, `INSERT`, `UPDATE`, and
   `DELETE`; import the schema through phpMyAdmin with the account that owns
   the database.
3. Upload `app/` and `migrations/` outside the web root, for example to
   `/home/CPANEL_USER/slm-review/`. Create
   `/home/CPANEL_USER/slm-review/private/config.php` from
   `config.example.php`, with a generated ingest token and a private storage
   path such as `/home/CPANEL_USER/slm-review-storage`.
4. Import `migrations/001_initial.sql`, then `migrations/002_build_order.sql`,
   then `migrations/003_monitor_version.sql`, then
   `migrations/004_layer_summary.sql`, then `migrations/005_run_mode.sql`,
   then `migrations/006_job_descriptor.sql`, then `migrations/007_session_ends.sql`,
   then `migrations/008_layer_reviews.sql`, then
   `migrations/009_layer_summary_renewal.sql`, then
   `migrations/010_layer_summary_dark_curve.sql`, then
   `migrations/011_layer_summary_scan_time.sql`, then
   `migrations/012_chamber_layers.sql`, then
   `migrations/013_layer_summary_curve_scale.sql`, then
   `migrations/014_session_geometry.sql`, then `migrations/015_session_packs.sql`,
   with phpMyAdmin into the new database.
   Later migrations are required when upgrading an existing install:
   002 adds the index behind the build-ordered timeline, 003 records which
   monitor build published each layer, backfilling history from the manifests
   already stored, and 004 adds the columns the session index is read from.
   Without 003 the ingest endpoint rejects every upload, because it writes a
   column that does not exist yet; without 004 it does the same, and the
   viewer's timeline request fails outright; 005 records whether each layer was
   watched live or replayed, which decides whether the viewer may call its
   elapsed figures print time. 006 stores the job descriptor, and 007 stores
   terminal session timestamps independently of immutable layer bundles. Import
   007 before deploying reviewer code that queries it. Import 008 before
   deploying `/review`; the page needs its decision table even for reads.
   Import 009 before deploying the code that reads it: it adds the unrenewed
   area to the session index, and without it both the timeline request and
   every ingest fail on the missing column. Like 004 it needs no backfill;
   rows summarised before it are re-read from their manifests, a bounded
   number per request. Import 010 before deploying the code that reads it: it
   adds dark-curve length, span, and rule severity for the session chart. Old
   publications are likewise backfilled from immutable manifests in bounded
   batches; a bundle that predates the detector stays missing rather than zero.
   Import 011 before deploying the code that reads it: it adds the measured and
   planned layer scan times for the **Time per layer** chart, and without it
   both the timeline request and every ingest fail on the missing columns.
   Older rows are backfilled from their manifests the same way; layers
   published before the monitor measured scan times stay *not recorded*.
   Import 013 before deploying the code that reads it: it adds the dark-curve
   detector's analysed bed area, the scale behind the defect chart's curve
   lane, and without it both the timeline request and every ingest fail on
   the missing column. Older rows are backfilled from their manifests in the
   same bounded batches (summary version 5); a manifest without the area
   leaves the curve lane empty for that layer rather than guessing a scale.
   Each version bump makes every row stale at once. The first timeline request
   for a session re-reads that session's manifests 250 at a time, writing each
   chunk back before reading the next. Before 2026-12-07 they were read in one
   result; a 3,557-layer session (71 MB of manifests) then exceeded PHP's
   memory limit and its timeline answered an empty HTTP 500 on every request.
   Import 014 before deploying the code that reads it: it adds the two tables
   behind the **3D preview** card (`geometry_objects`, `session_geometry`).
   Without it the card's request fails and shows an error, and geometry
   delivery from the sync agent is retried; layer ingest and the rest of the
   viewer are unaffected. It needs no backfill: a session has a preview only
   once its monitor publishes one.
   Import 015 before deploying the session storage controls. It adds two
   empty tables and leaves existing evidence untouched. Until it is present,
   the session picker can still show loose sessions but storage actions are
   unavailable. Deploying the code does not import SQL.

   **Deploy this service before the monitor that sends `run.mode`.** The
   validator accepts the field as optional, so a reviewer updated first is happy
   with old and new monitors alike; a monitor updated first would have every
   bundle refused. Unlike 003, 004 needs no backfill
   step: the read path fills older rows in from the manifests it already
   stores, a bounded number per request, and answers correctly meanwhile.
5. Upload the contents of `public/` to the hostname document root. Copy
   `public/app-root.example.php` to `public/app-root.php` and set its returned
   string to `/home/CPANEL_USER/slm-review`. Never upload `private/config.php`
   into the document root.
6. In cPanel **Directory Privacy**, require a new strong password for this
   hostname/directory. Configure the same username/password in the sync
   agent's `REVIEW_SYNC_HTTP_BASIC_*` environment variables.
7. Run the manual smoke procedure below. Only then set the agent's
   `REVIEW_SYNC_SERVER_URL` and start it with `--once`.

If a protected subdirectory is used rather than a dedicated hostname, set the
agent URL to the full base path, for example
`https://example.com/slm-review`. The PHP router honours that base path.

## Shareable links

Viewer state lives in the URL fragment, so a link can be pasted into a message
and it opens on exactly what the sender was looking at. The fragment is used
rather than a query string so a shared link costs no server round trip and
cannot collide with the router under a base-path install.

| key | meaning |
| --- | --- |
| `m` | monitor instance id |
| `s` | session local id, or `unassigned` |
| `live` | `1` follows the newest layer as it arrives |
| `r` + `l` | run local id and layer index, addressing one frame |
| `v` | media role, e.g. `diagnostic_overlay`, `underfill_mask` |
| `grid` | `1` opens the all-views grid |

```
https://review.example.com/#m=<uuid>&s=22&live=1
https://review.example.com/#m=<uuid>&s=22&r=33&l=144&v=underfill_mask
```

The fragment is rewritten as the viewer moves -- selecting a frame, stepping
with the arrows, changing view, opening the grid -- so the address bar is always
the link to copy and there is no separate share control to find.

A link either follows the build (`live=1`) or pins one frame (`r`+`l`), never
both: a link copied while following would otherwise silently mean a different
layer to whoever opened it later. A frame outside the opening window is paged
back to, and one that was never published says so rather than showing a
neighbour. History is replaced rather than pushed, so scrubbing a hundred layers
does not bury the back button.

The header also offers English/Ukrainian and light/dark display controls. Both
preferences are stored only in that browser and are intentionally omitted from
shared links. Changing language translates operator controls, state labels,
dates, and generated summaries; processor-supplied reason text remains the
verbatim evidence sent by the monitor. The selected layer shows its stats in a
single three-column, two-row tile. Capture time, scan time, status, and
processor, rules, profile, and monitor-build provenance are in **Technical
details**.

Below the printer log the build charts -- Defect area, Argon channels, Time
per layer -- sit side by side in one row, every canvas the same height so the
plots share a baseline; under 1280 px the defect chart takes a row of its own
and the other two share the next, and under 980 px they form one column. The
3D card at the top of the page shows the job's parts cut at the selected layer
once the monitor has published them, and says so until then (see "3D build
preview" below). An Argon or Time card is hidden when that session never
recorded the corresponding data.

The **Argon channels** card also carries what the selected-layer card used to
show of the argon: its pill is the selected layer's combined reserve, named
for its layer (`L2354 · 7.50 MPa`) because the other charts' pills report the
build's latest; each channel's reading for that layer sits beside its colour
in the legend, with how old the gauge reading was in its hover title (a
channel the layer did not record is dimmed, one it recorded but could not
read is a warning); and the **Argon left** runway is the line under the
chart. The readout follows a drag frame by frame.

The dark curve has no card of its own. Where a build traced one, the Defect
area chart gains a second lane: the curve's centerline length as a share of
the bed width, `skeleton_pixels / sqrt(roi_context_pixels)`. Both are in the
detector's working pixels, and the square root of the analysed bed area is the
bed's edge in those pixels, so 100% is a curve as long as the bed is wide. The
camera views the bed at an angle, so the share reads up to about 10% high or
low depending on where the curve lies; it is a scale for comparing layers, not
a measurement in millimetres. The lane has its own axis, so the defect areas
are not flattened under it, and the hover gives the share, the raw pixels and
the curve rule's result. A layer whose manifest has no bed area shows no share.
The selected-layer facts repeat curve measurements so the chart cursor and
evidence image can be checked together. The stats are tiles in rows of three
(two by two when there are four); every tile keeps its note's line, so the
card does not change height as the selection moves, and a value or note cut
short is whole in the tile's hover title. Stored warning/critical states are
colour coded. Captured, Scan time and Status follow as one wrapped line of
label-value pairs.

All three build charts expose exact per-layer details without interpolating
between samples. Hover with a mouse, or press and drag horizontally with a
finger, to see the nearest stored layer, its analysis state and every series
value plotted by that chart. A touch tooltip remains visible after release so
the finger does not cover the values; tapping elsewhere dismisses it. Vertical
touch scrolling remains available over the charts. Pressing on any chart
scrubs the build as the timeline does: the frame, the playhead, the
filmstrip, the 3D cut, the argon readout and every chart's marker follow the
pointer frame by frame, the drag holds on past the chart's edges, and the
selected-layer card and the layer's evidence load on release. A click is a
scrub that did not move. None of it scrolls the page. A finger is not
previewed until it moves sideways or lifts, and a swipe the browser takes for
a page scroll puts the selection back where it was. The printer log's stretch
past the last camera layer has no images, so pointing there selects nothing.

## Archiving an ended remote session

Use **Archive session** beside **Delete session** to reduce the number of
files on the hosting account. The session stays in the picker with its
layers, charts, decisions and 3D view available. The site combines JPEGs
and geometry into one private file for live reads. It keeps shared originals
while another session references them. MySQL still serves the metadata.
The main saving is the file count. JPEG and gzip data already use compression.

1. Import migration 015 and configure the private `session_delete_token`
   described below. Back up the database and media together. Start with a
   small ended session after its sync backlog has drained. Check that the
   host has space for another copy of the session media and a free file slot.
2. Select **Archive session**, confirm the session and enter the private
   token. The browser runs short batches. **Pause after this batch** or
   closing the tab leaves a checkpoint. Return to the session and choose
   **Resume**. **Discard partial copy** is available until cleanup begins.
   The site verifies the copy before removing any individual files.
3. Check the removed-file count, open several layers and check cPanel's file
   usage. One new file replaces the removed files. Shared files and any
   media delivered after the snapshot can remain separate.
4. **Download ZIP** streams the current published session to your device.
   The export includes session facts, raw publication manifests, images,
   review history, chamber summaries and available job geometry. It creates
   no permanent ZIP on the host. Test the ZIP locally before relying on it.
   A timeout requires restarting the download. Keep exports private.
5. **Restore files** recreates the separate files from the online copy.
   Check file and disk quotas first. Opening layers needs no restore.
   You can resume a failed restore. The site retires the packed file only
   after the original objects verify. A downloaded ZIP cannot be imported
   back into a deleted session through this interface.

Keep the private storage directory and MySQL backup in sync. A
`session-<id>.bin` file needs the offsets in `session_pack_items`.
Never remove a pack manually while its row exists. Restore files before
rolling back to software that cannot read packed media.

For a local lifecycle test, enable PDO SQLite and ZipArchive in the PHP CLI
and run `php tests/session-archive.test.php`. The test uses synthetic objects,
checks a ZIP64 export and omits MySQL row locks. Production uses PDO MySQL
and 64-bit PHP with `fsync`. It requires no ZIP extension or cron job.

## Deleting an ended remote session

The bottom of the main viewer offers **Delete session** for a
named session with a delivered end marker. This works for older ended sessions
as well as new ones after deployment; there is no new per-session metadata to
retrofit. It removes only the remote review copy, its review events, its 3D preview
link, and media and geometry objects that no other publication or session
uses. A packed session requires the matching archive ID and a finished
operation. Deleting it also removes its packed file. Local monitor layers, outbox bundles,
and the sync ledger are unchanged.

Storage operations are disabled until private `config.php` defines a separate random
secret of at least 32 characters:

```php
'session_delete_token' => 'replace-with-a-new-long-random-secret',
```

Do not reuse the ingest or review token. The dialog requires the exact session
name, the private deletion token, the currently displayed layer count, an ended
session, and a same-origin action header. A count change aborts the request so
the operator must reload before deleting late publications. Deletion is final
on this server: the monitor sync ledger considers accepted bundles delivered
and does not automatically republish them. Back up MySQL before removing any
record that must remain auditable. `tools/delete-session.sql` remains a manual
recovery procedure, not the normal interface.

## Session end delivery

Stopping the unified recording ends its print session permanently. The sync
agent reads that terminal state from the monitor's loopback session API and
delivers it to `POST /api/v1/ingest/session-ends` with the same ingest token used
for layer bundles. `session_ends` (migration 007) stores one immutable end time
per monitor/session ID. Repeated delivery of the same time succeeds; a different
time is rejected. The session list and layer-poll API prefer that terminal state
over any older `active` value inside an immutable layer bundle, including a
bundle uploaded after the stop. A viewer already open learns the change on its
next poll; its follow control reads **Latest** for an ended print. It can still
follow late evidence uploads without claiming that the printer is live.

A live poll refused with HTTP 401 or 403 and no JSON body was refused by the
site in front of PHP (Directory Privacy or the host's firewall), not by this
application, and retrying the same background request cannot clear it. The
viewer then fetches the page itself: a 200 or 401 means a navigation will work
or re-ask for the password, so it reloads once, keeping session and view in
the URL hash. It does not reload while a dialog is open, a field has focus, or
a typed review token, note or decision would be lost, nor more than once in
five minutes, nor when the page itself is refused. In those cases the notice
says the view has stopped updating and asks for a reload; it clears by itself
if a later poll succeeds.

The reviewer can show an old `active` label until the sync agent runs and the
end update succeeds. `review-sync --status` reports blocked end updates; after
repair, `--requeue-blocked` retries them. Existing ended sessions in the
agent's authorized scope are discovered after this upgrade, including sessions
whose last layer was published before recording stopped.

## Layer decision queue

After migration 008 and deployment, the reviewer uses a built-in token when
private `config.php` omits `review_token` or retains its example placeholder.
The same default is published in the browser assets and is loaded automatically;
it is a convenience value, not an access control boundary. Anyone who can reach
the site can read and record decisions under the shared `review-token-holder`
identity. Restrict site access through cPanel Directory Privacy or a trusted IP
allowlist if decisions must be limited to operators. A custom private
`review_token` of at least 32 characters overrides the default, and the browser
then asks for it. Do not reuse the ingest token.

Open `https://slm.artsystema.com/` and select a layer. **CV assessment review**
appears below **Technical details** only when the layer has a completed CV
assessment and its detail contains a completed, valid NODE1 Ollama
`vision_job` observation. The current remote layer API does not publish that
field, so the inline section is hidden for existing sessions. The existing
`/review` queue remains available for bulk review: it selects the latest
published session by default; `lmnlck` and `lmnst_2309` can be chosen from the
session list when their bundles are present. You can filter awaiting review,
CV flagged, all, approved, or rejected layers; search an exact layer number;
and open before, after, and CV analysis images. A selected layer links back to
the full viewer at that run and layer. Active sessions poll for newly published
layers while the page is visible.

**Approve CV** means the operator agrees with the recorded CV assessment of
that layer. **Reject CV** means they disagree. Neither button changes CV,
severity, incidents, alerts, or printer state. An optional observation can
describe what was seen. The queue opens the next unreviewed layer after saving
unless its checkbox is cleared; the main viewer stays on the selected layer.
A later decision for the same publication is
allowed and appears in decision history; the earlier event is never erased.

Every review API request requires `X-SLM-Review-Authorization: Bearer <review_token>`;
when private config has no custom review token, the public built-in default is
accepted. `GET /api/v1/reviews` lists the current decision for each publication
in one session, and
`GET /api/v1/reviews/{publication_id}` lists up to 100 recent events for that
committed layer. `POST /api/v1/reviews` also requires JSON and
`X-SLM-Review-Action: 1`. A UUID v4 idempotency key
deduplicates retries; `expected_review_id` rejects a stale page with HTTP 409.
The cPanel Directory Privacy user is recorded when PHP receives it, otherwise
the audit actor is `review-token-holder` and does not identify an individual.
During a 2026-10-03 check from the monitor host, the existing session API
answered without an HTTP login challenge. That may reflect an IP allowlist;
verify the intended access policy separately. With the published default, the
review API's token check does not restrict anyone who can access the site.

Back up the remote MySQL database with its media directory before applying
008. Apply the migration with phpMyAdmin, then update and deploy the dedicated
`slm-review-deploy` repository. Open the inline section and save
one decision on a non-operational test publication before reviewing a print.
The migration adds a table only and does not backfill or modify publications.

## Manual smoke procedure

1. Visit `/` and confirm the browser requests the Directory Privacy password.
2. Run the agent with `--once`; its JSON output should show `committed: 1` for
   a new bundle, then `attempted: 0` on the next pass.
3. Open the viewer. Select the session and confirm the index, verdict, defect
   chart point, and argon snapshot (on the Argon channels card) match the
   local manifest. Confirm the **Argon left** line under the argon chart
   reads either `~N h at R units/h` on a
   session whose reserve is falling, or a stated reason (`not enough committed
   layers…`, `argon steady…`) — it is fitted here from the layers' combined
   values, not sent by the monitor. Confirm each frame carries the burned
   `<print name> | <capture time>` strip along its top. Then check the viewer
   behaviours the operator depends on:
   - Work the transport centred under the timeline. From the middle outwards:
     play backwards and play forwards, then step one layer, then jump to the
     previous or next flagged layer. Hovering a control names it and its key
     (arrows step, `N` / `Shift+N` jump between flagged layers). Playing walks a layer at a time showing each one's
     preview; pressing it again, stepping, or dragging stops it and loads the
     evidence for the layer it stopped on. Each control is disabled when there
     is no build left in its direction, and playing stops following the live end
     rather than fighting the poll for the selection. The pill to the right of
     the transport sets the pace: 1× is one layer every 160 ms, 0.5× half that,
     2× double and 4× a layer every 40 ms; a press steps round them, a build already playing changes pace
     in place, and the choice is kept for the next visit. On a phone the pill
     sits in the transport's row and wraps under it on the narrowest screens.
   - Hover the timeline, or the build rail above it, with a mouse: the bubble
     gives the layer and its capture date and time. On the rail, a point with
     no layer here says *not received* (a gap) or *not received yet* (past the
     newest layer) rather than borrowing a neighbour's time.
   - While following the live end, scroll down to the charts and wait for a
     layer: the page returns to the top, where the new frame is. It does not
     while a note is being typed, a dialog or the enlarged camera is open, or
     the viewer is parked on an older layer. Selecting a layer from the
     timeline never scrolls the page: the view tabs above the frame scroll
     sideways to the held view and leave the page where it is.
   - Pinch the timeline to zoom, or wheel over it on a desktop. The navigator
     rail below (24 px on a desktop, taller on a phone for a thumb) keeps
     showing the whole build; drag its middle to pan and its
     ends to resize. Press `0` or double-tap to fit the build again.
   - Press on the timeline and drag *away* from it. A build of thousands puts
     about ten layers under every pixel, so the drag gears down the further the
     finger goes -- to roughly two layers a pixel, then half of one, then a
     layer every several pixels -- and the bubble says when it has. The layer
     under the finger does not jump as the gearing changes. A build already
     finer than a rung asks for is left alone, so a short one never crawls.
   - Press and drag along the timeline directly under the image; frames follow
     the finger and the bubble names the layer being passed. Then drag along
     any build chart: the frame, the playhead, the 3D cut and every chart's
     marker follow it the same way, and the page does not move. While dragging,
     the selected layer's kicker says *preview* and the evidence for the layer
     landed on loads when the drag stops -- a drag crosses hundreds of layers
     and must not fetch a build's worth of them.
       Supported touch devices provide a light tick as the selected layer changes;
       unsupported browsers and reduced-motion sessions remain silent.
   - Switch among Before, After, Analysis and the
     detector views. The frame must not change size or position between them.
   - Switch between EN and УКР and between light and dark themes. Reload and
     confirm both preferences persist. Expand and collapse Technical details;
     the verdict and capture/status facts must remain visible, and the argon
     readout on its chart card.
   - Pinch or double-tap to zoom, drag to pan, and confirm the zoom is held
     when the layer or the view changes. `0` resets it.
   - Swipe left/right on an unzoomed image, and use Left/Right, Home/End and
     the number keys.
   - With the **Live** chip lit, run the agent again with `--once`. The new
     layer must appear and be selected **without reloading the page**. Click
     the chip, or select any earlier layer, and confirm it stops following
     while still reporting that new layers arrived.
   - Repeat at a narrow mobile viewport without horizontal page overflow.
   - On a session of a few thousand layers, confirm the notice reports the
     whole build on the first load with no **Load earlier** to press, then step
     with the arrows and drag the timeline. The filmstrip keeps only the chips
     near the viewport in the page, so its scrollbar is as long as the build
     while the strip itself stays responsive; the selected chip must always end
     up highlighted and in view. Stepping onto a layer whose detail has not
     arrived shows "Loading this layer's evidence"; it must never say the
     evidence was not published.
4. Stop the server during a pass or temporarily use an invalid URL. Confirm
   the monitor continues normally and the agent reports a retry/backlog.
5. Restore the URL and run `--once`; confirm no duplicate remote layer appears.

## cPanel Git deployment

Do not clone the full `slm-monitor` repository into shared hosting. Its tracked
datasets and history are much larger than the remote application. Publish the
`remote-review/` subtree to a dedicated deployment repository instead; in that
repository this directory's `.cpanel.yml` becomes the top-level deployment
manifest required by cPanel.

After creating an empty deployment repository on GitHub, publish the subtree
from the monitor checkout:

```powershell
.\remote-review\tools\publish-deploy-repo.ps1 `
  -RepositoryUrl https://github.com/artsystema/slm-review-deploy.git
```

In cPanel **Git Version Control**, clone the dedicated repository into a new
private path such as `slm-review-git`. Keep the production directories separate
from the clone. On **Pull or Deploy**, first choose **Update from Remote**, then
**Deploy HEAD Commit**. cPanel requires a clean checkout and runs the checked-in
tasks in order.

**Import any new migration before deploying the code that needs it.** Migrations
are never run automatically (see below), so a deploy that expects a column the
database does not have yet fails every ingest until the SQL is imported — the
uploads are retried rather than lost, but the reviewer stops receiving layers in
the meantime. `003_monitor_version.sql` is one of these: the code deployed with
it writes `publications.monitor_software_version`.

This GoDaddy account keeps the SLM production folders below `public_html`, so
the checked-in deployment targets are:

- `/home/khzr7u2xld10/public_html/slm.artsystema.com`
- `/home/khzr7u2xld10/public_html/slm-review`
- `/home/khzr7u2xld10/public_html/slm-review-storage`

The deployment manifest copies only `app/`, `migrations/`, `public/index.php`,
`public/assets/`, and deny-access files for the private directories. It verifies
that the existing private configuration and public app-root file are present,
then leaves these operator-owned paths alone:

- `slm-review/private/config.php`
- frame data within `slm-review-storage/`
- `slm.artsystema.com/app-root.php`
- `slm.artsystema.com/.htaccess`

Leaving `.htaccess` out is deliberate: cPanel Directory Privacy writes its
authentication directives in the public site file. The deployment does install
deny-all `.htaccess` files in `slm-review/` and `slm-review-storage/` because
this account currently keeps those private directories below `public_html`.
Database migrations are copied for review but are never executed automatically.

If cPanel leaves **Deploy HEAD Commit** queued, use cPanel **Terminal** to run
the same guarded deployment directly:

```bash
bash /home/khzr7u2xld10/slm-review-deploy/tools/deploy-cpanel.sh
```

The script validates the production layout before copying anything and
preserves `private/config.php`, frame data, `app-root.php`, and the public site
`.htaccess`. It also denies direct web access to the private app and storage.

## Chamber atmosphere from the printer log

The **Chamber atmosphere** card, above the metric charts, plots what the
printer's own job log records inside the build chamber, one point per printer
layer: oxygen (%), chamber pressure (mbar), chamber temperature and build plate
temperature (°C) and the environment flow sensor (%). Relative humidity (%) is
relayed and stored but not drawn: it sat near 5.5 % throughout job 241126 and
has not yet told an operator anything.
Supply-side columns (inlet pressure, inlet flow, filter differential pressure)
are deliberately not relayed: they describe the gas piping, not the chamber.

How a reading gets here:

1. The monitor reads `/Job Logs/<job>.csv` on the printer FTP, the log of the
   job its live watch follows, once a minute. It asks only for the bytes
   appended since its last read (FTP `REST`), in chunks of at most 4 MiB, so
   every row the printer writes (about one every 2 s) is read; nothing is
   sampled. Rows are grouped by the log's `Scan System.Current Layer`, which
   numbers layers as the camera folder does.
2. Each layer is reduced, per channel, to its lowest, highest and mean reading
   and how many readings that was. The chart's line is the mean and its shaded
   band the lowest-to-highest range, so a spike that lasted seconds inside one
   layer still shows. An empty cell is a missing reading, never zero; a layer
   with none is a gap. The layer in progress is sent as it grows and once more
   when the next layer starts.
3. `review-sync` pulls new or changed summaries from the monitor's loopback
   API and posts them to `POST /api/v1/ingest/chamber-layers` (ingest token,
   at most 500 a request). A late retry cannot overwrite a newer summary of the
   same layer: the one with the later last log row wins.
4. The viewer reads `GET /api/v1/chamber-layers` when a session opens, then
   once a minute for what was stored since.

Expect two to four minutes from the printer's reading to the chart: the printer
writes its log about 16 s behind, and the monitor, the sync agent and the
viewer each look once a minute or so. It is for awareness over minutes, not an
alarm. While the session is active, the line under the chart turns amber once
the newest reading is more than ten minutes old.

The chart shares the camera layers' axis, so its selection and hover line up
with the other charts. The camera analysis falls behind while the printer runs
short layers (about fifty layers on job 241126), and the log does not wait for
it: log layers past the newest camera layer run on at the right, shaded behind
a dashed line and counted as `+N from the log only`; hovering one says
*printer log only*. A session the log never reached shows no card.

A build that a power loss moved into a new camera folder has one log per
folder. The monitor follows the current folder's log and reads each of the
session's earlier folders' logs once, so the chart covers the whole build. The
layer the outage cut short is in both logs; the reviewer keeps the summary with
the later reading, which is the redone layer.

### Deploying the chamber log

Each step tolerates the next one not being done yet, so do them in this order:

1. **Back up the remote database, then import
   `migrations/012_chamber_layers.sql`** with phpMyAdmin.
2. **Deploy the reviewer:** in cPanel **Git Version Control**, **Update from
   Remote**, then **Deploy HEAD Commit**. The card stays hidden until rows
   arrive.
3. **Restart the sync agent** so it runs the new code (stop the running
   `run-windows.ps1` supervisor and start it again, or use the Windows
   launcher). Until the monitor serves the log, the agent skips it quietly and
   keeps delivering layers; if the reviewer lacks step 1, each pass reports
   `chamber log delivery failed` and retries, and layers still flow.
4. **Enable the reader on the monitor:** set `SLM_MACHINE_LOG_ROOT=/Job Logs`
   in `backend/.env` and restart the backend at a safe moment. During a print
   use the mid-print restart runbook in `docs/operations.md` (cold resume).
   The restart also applies the monitor's database migration
   (`machine_log_layers`). An empty value turns the reader off.

To check it: `GET http://127.0.0.1:8000/api/machine-log/status` on the monitor
PC reports `state: following`, the log name, rows read and the newest row's
time; each sync pass reports `chamber_layers_sent`; the card appears for the
session in the viewer.

## Viewer at build scale

The build rail can show an approximate **time remaining** once a live FTP
watch has a job descriptor and at least ten consecutive printer layer stamps.
When available, the ETA follows the received-layer count on the same line,
as a bordered label (`183 of 2,355 (≈2d 8h left)`).
The monitor sums the job file's future per-layer scan times, then adds the
recent difference between printer elapsed time and planned scan time per
layer. It publishes one numeric estimate with each new layer. The viewer uses
the newest matching layer's estimate and hides it after 20 minutes without a
new layer; old bundles and batch replays have no ETA. It is an operational
forecast, not a printer completion guarantee. No database migration is needed:
the estimate travels in the manifest's existing numeric analysis metrics.

A session runs to thousands of layers, so the viewer is written against the
pixels rather than the layers:

- The filmstrip renders a window of chips over a rail as wide as the build,
  reusing about thirty nodes as it scrolls, with one delegated click handler.
  Chips outside the window leave the document so the browser can release the
  thumbnails behind them.
- The severity strip and both charts reduce to one column per device pixel,
  keeping each column's extremes -- the worst severity, and the minimum and
  maximum reading. A single flagged layer or a one-layer spike therefore still
  paints on a build far longer than the strip is wide.
- Both charts share one layout: a caption over each lane, round-number value
  ticks in a gutter sized to the widest label, and layer numbers along the
  bottom, on canvases of equal height so the two plots line up across the row.
  The Defect area chart plots deficit and unrenewed area (share of the bed)
  per layer; its headline is the latest reported deficit area. The rolling
  defect rate (share of the last 40 layers) it used to carry was hidden on
  2026-12-06: it smeared one bad stretch across forty layers either side, and
  the flagged layers are already marked on the timeline and counted in the
  notice. `defectRateSeries()` stays in `review-core.js` with its tests. A
  layer without a renewal measurement is a gap, and a build with none dims
  that legend entry.
- The selected layer's deficit area, unrenewed area, confidence and state are
  separate bordered tiles, styled like the monitor's defect stats.
- Under the tiles, **Scan time** follows **Captured**: how long the printer
  spent exposing that layer, for example `≈ 8m 46s (plan 8m 32s)`. The
  measured figure comes from a live FTP watch and the plan from the job
  descriptor; either may be absent, and a bundle with neither reads
  *not recorded*. Hover the value for how it is measured. The numbers are the
  monitor's `layer_scan_measured_seconds` and `layer_scan_planned_seconds`
  layer metrics. The sidebar reads them from the layer detail; the build chart
  below reads them from the session index (migration 011). Layers published
  before the monitor sent them stay *not recorded*. The monitor also writes it
  into the bar burned onto each image, after the date
  (`... | 2026-11-25 12:53 +0200 | scan ~8m 46s (plan 8m 32s)`).
- **Time per layer** is the last build chart in the row. It
  plots, in minutes per layer, the measured scan, the job file's
  planned scan (dashed), and the layer cycle: the time between consecutive
  layers' captures, drawn only on a live watch (`run_mode` `watch`) and only
  between consecutive layer numbers. The cycle therefore also covers layers
  published before scan times existed. The value axis is capped at the 98th
  percentile of the plotted values so a single long pause does not flatten
  the build; a value above the cap is drawn on the top edge, and the tooltip
  always gives the exact figure. Layers the job plans at 0 s (nothing to
  expose, only a recoat) are left out of all three lines, the axis and the
  header figure, and the lines join across them; the tooltip on such a layer
  still gives its values. A missing value is a gap. The card is hidden for a
  session with none of the three.
- Series are recomputed when layers arrive, not when the selection moves.
  Stepping a layer redraws the frame, the sidebar, the playhead and the chart
  marker only.
- `public/assets/review-core.js` holds that arithmetic with no DOM in it. Run
  its tests with `node --test "remote-review/tests/*.test.mjs"`.
- JSON responses are gzipped when the client accepts it and the host is not
  already compressing them; a layer window compresses about ten to one.
- The timeline arrives as one session index rather than pages of full layer
  rows: 467 B per layer raw and 73 B gzipped against 4,517 B, so a 3,631-layer
  build is 0.25 MiB in one request instead of 15.6 MiB across fifteen presses
  of a button. There is no **Load earlier** control any more because there is
  nothing left to load. The per-layer detail -- metrics, processor, media,
  reading ages -- is fetched for the layer being looked at and its neighbours,
  and the sidebar says "loading" rather than "unknown" while it is in flight.
- The strip zooms, and the navigator rail under it always shows the whole build
  with the strip's window drawn on it -- so magnifying part of a build never
  costs the sense of where that part is in it. Pinch the strip, or wheel over
  it; drag the navigator's middle to pan and its ends to resize. `0` or a
  double-tap fits the whole build again. The window follows the selection only
  when the selection deliberately moves -- stepping, playing, jumping to a
  finding -- because doing it on every repaint made the view snap back the
  instant the operator panned somewhere else.
- Dragging is also geared: the further the finger moves off the strip, the fewer
  layers a pixel covers. It reckons from the window's scale rather than the
  build's, so zooming and gearing compose instead of fighting. See
  `scrubScale()` and `clampWindow()`.
- The two finding controls are tinted, held back until wanted, and greyed out
  when there is no finding that way, so the transport never offers what it
  cannot do.
- Above the bars is a time ruler, labelled, at an interval chosen for the span
  actually on screen -- six-hour marks across a two-day build, finer as it is
  zoomed. The marks are absolute times from the session's first layer, so they
  stay on the same layers as the window pans and while playback pushes it
  along. Measuring them from the window's edge instead made a notch mean a
  different thing at every zoom level and slide about during playback.
  The x axis counts layers, not seconds, so the marks spread where the machine
  was quick and crowd where it was not -- the only thing on the page that shows
  the build's pace. Marks that would share a column are dropped rather than
  smeared into a wall, which is why a long stoppage shows as a jump in the
  labels.
- A stoppage breaks the strip. The threshold is a multiple of the build's own
  median layer time rather than a number of minutes, so it means the same on a
  fast machine and a slow one. Nothing is wrong with the layers either side --
  the time between them is the finding, and the severity strip has no bad layer
  to colour. It is drawn as a break rather than in amber for that reason.
- Nothing is drawn over the frame, which carries the printer's own text. The
  selected layer's kicker reads `SELECTED LAYER · 600/600 · +18h 12m`, then
  what the stage shows when it is not the evidence itself (preview, loading,
  the number of views in the grid); hovering the figures says what the time
  is. The status notice sits directly below the frame viewer. `captured_at` is the analysis timestamp: the frame's own time on a live
  `watch` run, and the replay's on a `batch` one. The manifest now carries
  `run.mode`, so a live build's figure is print time, a replay's is labelled
  `replay`, a session holding both claims neither, and a layer from a monitor
  that predates the field gets the figure with no claim attached. A replay also
  draws no stoppages: its gaps are the breaks between replay runs, and the
  machine was not even running.
- Because the whole build is loaded, the charts and the **Argon left**
  figure are computed over the build. They used to be fitted over however many
  pages had been loaded, so they moved when the operator pressed the button.
  Both are recomputed when layers arrive rather than when the selection moves.
- Layer detail is fetched when the selection settles, never while it is moving,
  and what has been fetched is bounded. A drag across a 3,600-layer build costs
  three requests, not one per layer passed.
- The severity strip mutes the stretches whose frames are not held locally, so
  it is visible where scrubbing will be instant. It is opacity, not colour: no
  hue is added or changed, because the strip's colour means severity and only
  severity. Only measured, quiet stretches mute -- a finding is drawn at full
  strength wherever it is, and so is a stretch with no verdict, since not
  knowing is something the operator needs to see. A stretch reads as held only
  when *every* layer under it is, so the mark never promises more than it has.
- A session longer than one index request is cut at its start, not its end: a
  build in progress is watched through its newest layers. The notice says the
  timeline was cut and that the figures cover only what it lists.

## 3D build preview

The card at the top left of the page shows the job's parts as the printer's
job file describes them, cut at the selected layer's height and shaded by what
the monitor reported for every layer below it. It is labelled experimental.
Its description -- the job's plan, not the part as built; the camera's layer
taken as the job's; how far it was simplified -- is not printed on the card:
hover over the layer and height at bottom left to read it. Screen readers
announce it with the stage. The colour key sits at top left and moves below
the canvas on narrow cards. The top-right toolbar uses the frame viewer's button sizes
and zoom order. Select **?** for mouse or touch instructions. Select it again
or press Escape to dismiss them.

Where it comes from. While a session watches an FTP job folder, the monitor
reads the loaded job's `Parts_Supports_3mf/` folder on the printer
(read-only: one listing, then bounded downloads of part and companion support
files), simplifies the parts to at most 200,000 triangles and the supports
separately to at most 50,000,
keeps the result under `data/job_geometry/` (the printer holds only the
loaded job, so it cannot be fetched later) and writes one entry to the review
outbox. The sync agent links it to the session, uploading the file only when
this site does not already hold it. The file is `slm-geometry/1`: a small
JSON header (job, bounds, per-layer Z, parts, simplification) and quantised
vertex and index arrays, gzipped, about a megabyte for a large part.

What it shows:

- **Cut height** is the top of the selected layer from the job's own `<Z>`
  table, not layer × thickness. The lower-left label shows it (`layer 2056 · z 82.24
  mm`). The camera's layer number is taken as the job's layer number, as the
  ETA already assumes; the description says so.
- **Below the cut**, each band is the worst result published for the layers it
  covers. Ranks, lowest to highest: normal, *no layer published*, *no
  verdict*, info, warning, critical. A layer the monitor did not publish, or
  could not judge, is never drawn as normal. When zoomed out, one pixel can
  cover many layers; it takes the worst of them, so a single flagged 0.04 mm
  layer stays visible.
- **The cut face** is the selected layer's cross-section, filled in that
  layer's own colour (the selection colour for a normal layer).
- **Above the cut** is a faint ghost: what is still to be printed.
- **Support** toggles published support meshes. They start hidden and use
  a separate colour below the cut and a faint ghost above it.
- For a parts-only job with raised meshes and a usable layer thickness,
  **Support** toggles a projection labelled **Estimated supports** in the
  legend. The viewer projects each mesh onto the plate
  and extrudes its footprint up to that mesh's lowest point. The translucent
  hatching rises with the selected layer, with a faint ghost above the cut.
  It starts visible and can be switched off. This estimate can miss fine gaps,
  fill space under overhangs and miss supports above the lowest point. Parts
  touching the plate get no estimate. If the projection exceeds the viewer's
  budget the parts remain available on their own.
- Drag to turn, Ctrl + wheel or the buttons to zoom, double-click to reset. A
  plain wheel scrolls the page. With the canvas focused, the arrow keys turn
  the view instead of stepping layers.
- **Pan**: right-drag, middle-drag or Shift + drag moves the view, the model
  following the pointer; Shift + arrows step it. The pan button (four arrows)
  makes a plain drag pan, and gives the stage every touch, so one finger pans
  and two pinch and pan without scrolling the page; it stays on until pressed
  again. Two fingers also pan out of pan mode where the browser lets them.
  The point the view turns about stays inside the build's bounding sphere, so
  the build cannot be pushed off screen. Reset recentres.
- **Centring**: the view turns about the middle of the parts' footprint, at the
  height where their outline on screen is balanced top to bottom over a full
  turn. Aiming at the middle of the bounding box drew a wide build low, its
  near edge projecting far larger than the top of a narrow part.
- **Idle orbit**: left alone, the view turns slowly (one turn in two minutes,
  at most 30 frames a second). Any touch, drag, key, wheel zoom or button stops
  it until the view has been left for 8 s; a mouse over the stage holds it.
  It does not run with *reduce motion* set, in a hidden tab or off screen, and
  the canvas's `data-orbit` says whether it is `running` or `paused`.

States: *not available* until the monitor publishes geometry for the session
(the page checks again every five minutes while it is open, and likewise after
a download that failed), *loading*, and
explicit messages when WebGL2 is missing, the file cannot be read, or the
graphics context is lost. The viewer needs a published part mesh even for
estimated supports.

Requests: `GET /api/v1/geometry?monitor_instance_id=…&session_id=…` returns
the session's `geometry` descriptor or `null`; `GET /api/v1/geometry/<sha256>`
serves the stored file as-is (still gzip, immutable cache), and the browser
inflates it. Ingest is `POST /api/v1/ingest/session-geometry` and
`PUT /api/v1/ingest/geometry/<sha256>` with the ingest token. The upload is
checked before it is stored: at most 16 MiB compressed and 64 MiB inflated
(inflated in steps, so a bomb is refused early), the `SLMG` magic, version 1,
the header's shape, and every part's arrays inside the body. A link is
newest-wins on its `created_at`, so a monitor that rebuilds the preview
replaces it and a delayed old link does not.

Limits to keep in mind: simplification keeps the shape, not fine features
(walls thinner than its grid close up), though a closed part stays closed;
estimated supports cannot establish what was actually printed. A job whose parts change after the
session starts keeps the preview it was first given until the monitor
publishes a newer one.

## Layout

```text
remote-review/
  app/                    PHP application code, deployed outside web root
  migrations/             import once through phpMyAdmin
  private/config.php      created by operator, never committed or public
  public/                 only these files enter the web document root
```

Media objects are stored outside the web root and are served only through the
read API after the cPanel directory protection challenge. They are deduplicated
by SHA-256. 3D preview files sit beside them as
`geometry/<aa>/<sha256>.slmg.gz`, also by hash, and are served the same way.
The original manifest JSON is retained together with normalized
fields. The service accepts only the fixed roles declared by the bundle
contract, including raw-before, raw-after, diagnostic overlay,
illumination-flattened, bounded detector stages, thumbnail, and legacy key-view.

`illumination_flattened` is additive to the strict version-1 contract. Deploy
the remote reviewer first, then the sync agent, and only then restart or upgrade
a monitor whose default publication set includes it. An older agent or server
rejects an unknown role by design so evidence is held rather than misread.
The viewer hides this historical role from its view selector; existing media
remains stored. The session list displays the name and state from the newest
committed publication, so a renamed active session appears under its new name
after the next layer is uploaded.

Every frame the monitor sends already has a `<print name> | <capture time>`
strip burned along its top, so a frame opened from a shared link still names its
build once the page around it is gone. The service stores and serves the frames
as received; it does not add or read the strip.
# Concurrent detector findings (2026-10-30)

The selected-layer explanation now lists every recorded elevated channel,
including bottom-edge and broad-dark observations, beside the primary reason.
It reads existing numeric metrics and does not infer missing historical
verdicts. No migration or media-role change; new Analyze images retain the
four-image contract. Deploy the updated viewer assets through the usual
deployment repository/cPanel path.

New broad-dark observations can distinguish a held episode from current
evidence and measurement availability. The selected-layer explanation labels
these separately; a current warning elsewhere is not described as a new
critical detection. Legacy observations without these metrics keep their
recorded meaning. This is an asset-only update with the same four-image
contract and no remote migration.
