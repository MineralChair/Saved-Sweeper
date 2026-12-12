# Saved Sweeper

A Chrome extension (Manifest V3) that bulk-unsaves your Instagram saved posts.

## Install
1. Unzip this folder.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick the `saved-sweeper` folder.
3. Open instagram.com while logged in, click the toolbar icon.

## What it does
- **All saved posts**: unsaves everything in Saved. This also empties every collection.
- **Collections**: pick one or more collections.
  - By default, posts are removed from the chosen collections only and stay in All posts.
  - **Unsave everywhere** fully unsaves them instead.
  - **Delete each collection once it's empty**: after a collection is cleared, it checks the collection is empty and then deletes it. A collection that still has posts is kept.
- **Limit**: stop after N posts. Leave it empty to unsave everything.
- **Speed**: Careful (3–6 s per post), Normal (1.5–3 s), or Fast (0.8–1.5 s). Every mode also takes a longer break every 40–80 posts.
- Live count, posts-per-minute and elapsed time. There's a progress bar when the total is known, a toolbar badge, a small panel on the Instagram page with its own Stop button, and a history of the last 15 runs.

## How it works
The engine (`runner.js`) is injected into your open Instagram tab and calls the same web API that instagram.com uses, with your existing session:

| Purpose | Endpoint |
|---|---|
| List collections | `GET /api/v1/collections/list/` |
| Saved posts / collection posts | `GET /api/v1/feed/saved/posts/`, `GET /api/v1/feed/collection/{id}/posts/` |
| Unsave a post | `POST /api/v1/web/save/{pk}/unsave/` |
| Remove from one collection | `POST /api/v1/media/{pk}/unsave/` with the collection id. It checks the result on the first post, see below. |
| Delete a collection | `POST /api/v1/collections/{id}/delete/` |

Safety behaviour:
- **HTTP 429 (rate limit)**: waits 1, then 3, then 10 minutes, or longer if Instagram's `Retry-After` header asks for it. After that it stops.
- **Action Blocked / `feedback_required`**: stops right away.
- **Remove from one collection**: on the first post it checks that the post left the collection but is still saved. If Instagram unsaved it everywhere instead, the post is saved back into the collection and the run stops, so it never unsaves more than you asked.
- Clicking **Start** asks for a second click to confirm.
- Nothing leaves your browser. There's no license server, no telemetry and no remote config.

## Notes
- Keep the Instagram tab open. Reloading or closing it ends the run, and the popup will say so. You can close the popup or switch tabs.
- Instagram's private web API isn't documented and can change. If unsaving starts failing, the run stops and tells you rather than carrying on.
- Bulk actions can trigger Instagram's limits. Careful speed and a limit of a few hundred per session are the safest choice.

## MIT License
- Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

- The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

- THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
