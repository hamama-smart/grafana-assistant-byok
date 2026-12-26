# Changelog

## 1.5.1

- **Personal rules and choices can't be lost any more.** When Grafana failed to return them as the chat opened, the next rule or model you saved replaced all the earlier ones. Now they are read again and merged. If Grafana doesn't save your rules, the chat says so.
- A model or effort picked while your preferences were still loading isn't switched back.
- The context meter's estimates stay accurate during long answers with many steps.

## 1.5.0

- **Monthly usage limits.** Admins set a default limit in US dollars for every user, and other limits for single users. The configuration page shows what each user used this month; users see their own usage, a notice from 80%, and a clear message at the limit. Counts survive restarts.
- **Any model.** Users can pick any model their provider offers, from a searchable list that shows prices and context sizes. The models on the configuration page are now recommendations: they come first in the list, and one of them is the default. Before, users could pick only those.
- **Charts in answers.** The assistant can show a live Grafana chart inside the conversation, with a button that opens its query in Explore.
- **Answers no longer get lost.**
  - The question is saved when it's sent, and the work after every step. After a reload or a crash the answer shows as interrupted, with **Continue** and **Try again**.
  - A connection that breaks in the middle is reported. Before, the part that had arrived looked like the whole answer.
  - A busy provider (rate limit, overload) is asked again up to three times, and the chat says so.
  - When an answer fails, the steps that finished stay in the conversation, so the next message builds on them.
  - When the browser's storage is full, the conversation stays on screen and says that it isn't saved.
  - Long answers aren't cut after a fixed time any more, only when the provider goes silent for three minutes.
- **Stop really stops.** Tool calls that were still waiting no longer run after you press Stop.
- **Edit and compare.** Edit the last message (or press the up arrow in an empty composer) and ask again. Earlier answers are kept, and you can switch between them.
- **Conversations:** search, rename, and undo after deleting. You can read or start another conversation while an answer is being written. Two browser tabs no longer overwrite each other's messages.
- **Layout:**
  - The floating window has a steady size. It used to grow with the conversation until its header was off the screen.
  - On phones the composer stays in view, also above the keyboard, and Enter starts a new line.
  - Code blocks have a header with the language, **Copy**, and **Open in Explore** for PromQL, LogQL and TraceQL.
  - Mixed Hebrew, Arabic and English text gets the right direction per paragraph, list and table.
- **Dashboard edits keep what they don't change.** Tabs, auto grids, library panels, repeats, ad hoc filters, annotations and transformations used to be damaged or refused.
  - Edits apply only the differences, and the result names any panels, variables or annotations that were removed.
  - A wrong or missing dashboard uid is an error; the assistant no longer edits whatever is open.
  - Large dashboards are read as an outline with parts, and tall ones are captured in readable pieces.
  - Panels can switch to a mixed data source without breaking their queries.
  - Screenshots show every row, not only the first, and a tall panel can be looked at in parts too.
  - A new dashboard is always built on the new page. If another unsaved one is open, the assistant says so.
- **Alerting tools:**
  - They keep a rule's group and timings, report arguments they can't use, and work in every organization.
  - New passwords and tokens for contact points are saved. They used to be dropped, although the assistant said they were filled in.
  - Secrets in an open contact point form are hidden from the model.
  - Changing one setting of a contact point keeps its saved secrets and the settings next to it. The answer names the integration that was changed.
  - Silences with "is not" matchers keep them, and several contact points or silences can be edited one after another.
- **Configuration page:** it always shows the current settings; coming back to it used to show the ones from before the last save. Resetting the API key really removes it, and a saved key is never sent to another server. A save changes only what you edited, and tells you if someone else changed the same thing meanwhile.
- **Security:**
  - Images from other sites in an answer become links. Loading them by itself could have sent data out if a dashboard or log line contained instructions for the model.
  - The assistant is told to treat what it reads as data, not as instructions.
  - Anonymous visitors can't use the organization's API key.
- **Faster:** calls that only read run side by side, and a streaming answer redraws only itself.
- **Other providers:** requests to OpenAI and other compatible servers no longer contain OpenRouter-only fields. Token counts work with them, and so does the thinking of servers that send `reasoning_content`, which is now also sent back: DeepSeek's own API refuses tool calls without it. **Test connection** sends the same kind of request as a chat.
- **Connection to Grafana's tools:** it reconnects by itself after Grafana restarts, and an expired login is renewed or explained.

## 1.4.2

- The plugin's display name is now **Assistant BYOK**. The plugin ID is unchanged.
- The development setup and the docs use the official Grafana LLM app. The README explains whose permissions its tools run with.
- Conversations saved by versions before 1.0.0, under the plugin's old ID, are no longer imported.

## 1.4.1

Fixes and polish from hands-on QA (Grafana 13.4, Prometheus and TestData, a DeepSeek model through OpenRouter).

- **Configuration page:**
  - A **Test connection** button checks the provider URL, the key and each model, and shows the provider's own error message.
  - Model ID fields suggest the provider's models. Picking one fills the label, image support, reasoning and context size.
  - An ID the provider doesn't list gets a warning.
- **Alert rule drafts no longer crash Grafana's form.** Queries are normalized: ref IDs, expression data source, and numeric time ranges, so `"1h"` becomes 3600. If the form still fails to open, the tool reports it instead of claiming success.
- **Provisioned alert rules and contact points:** Grafana refuses changes to them from its editor. The assistant no longer opens a form the user can't save. It explains why, shows the change to make at the source, and offers an editable copy (Duplicate, or a new contact point).
- **Clear provider errors:** an unreachable provider says why (refused, unknown host, timeout) and where to check it. A rejected key, missing credit or rate limiting is said in plain words, followed by the provider's own message.
- **Save settings** on the configuration page also saves organization rules that were edited but not saved with their own button.
- **Stopping an answer keeps it.** The partial answer and the tools that ran stay in the conversation, so a follow-up knows what happened.
- **Conversations survive a reload.** The conversation on screen continues if it was used in the last 6 hours.
- **Chat layout:**
  - Finished work shows as one compact line ("5 steps · thought for 3s") that expands.
  - Wide tables wrap instead of scrolling sideways, and a long query in a sentence or a table cell wraps instead of running off the panel. Short code like IDs stays on one line.
  - The composer's pickers fit a narrow side panel, with the full value in a tooltip.
  - The full-page chat is titled instead of "Home". On a phone it no longer squeezes the chat beside the conversation list: the list opens from a Conversations button.
- **Better results:**
  - New stat and gauge panels get neutral thresholds instead of Grafana's default "red above 80".
  - The prompt asks for units and fitting thresholds.
  - Notes between tool calls are in the user's language.
  - SQL panels: one series per group comes from a `metric` column instead of a hard-coded column per group, and the time macro is one that doesn't end in a syntax error.
  - The SQL tools are offered only when Grafana has a SQL data source.
  - Asking for data that isn't there (logs without a logs data source) gets a direct answer, not a long hunt through metrics.
  - Viewers get one refused edit and an explanation, not repeated attempts.
- **Panel images:** `get_panel_image` is offered only when the image renderer is installed and the model accepts images. MCP image results reach the model as images.
- **Full browser storage no longer wipes the history.** Saving a conversation used to keep only that one and drop all the others. Now only the oldest are left out, as few as needed.
- **Lighter on every Grafana page:** the plugin's entry file, which Grafana loads on every page, is 21 KB instead of 323 KB. The MCP client now loads with the chat.
- **Filled forms don't show false errors.** A silence drafted by the assistant showed "Required." under its filled-in matchers. The form is now validated again once the values are final.
- **"Who am I" and snapshots answer for the user.** The Grafana LLM app's `user_info` and `list_snapshots` act as its service account: one described the service account, the other always listed no snapshots. Both now run as the signed-in user.
- **Plugin skills are found when they're needed.** Skills from other plugins used to apply only when a conversation was opened with one attached. The prompt now lists them briefly, and the model loads one with `load_skill` when a request matches.
- **Works when Grafana is reached at another address** (Tailscale, a reverse proxy, a LAN IP). The MCP connection used Grafana's configured root URL, so the side panel failed to load ("Extension failed to load"). It now connects through the page's own address. If the connection fails anyway, the chat still opens with a warning instead of crashing.
- **Floating chat window, as in Grafana Cloud.** With Grafana's `grafana.extensionSidebarFloating` toggle on (see the README), the chat opens as a floating window that can be docked. On a phone's narrow window:
  - The composer's pickers become icons instead of overlapping.
  - The title stays on one line.
- **No false "a dashboard is open".** Grafana's dashboard edit API exists on every page, so the prompt told the model a dashboard was open even on the home page. That note now appears only on dashboard pages.
- **A prompt on Grafana's home page**, like Grafana Cloud's: ask a question there and it continues in the side chat. It fills Grafana 13's `grafana/homepage/assistant/v1` slot, which Grafana offers only to the `grafana-assistant-app` plugin ID.
- **On phones**, where Grafana hides the top bar's Assistant button, search (the command palette) now has an **Open Grafana Assistant** action. Before, the only way in was "Search with Grafana Assistant", which appears only when a search finds nothing.
- **Small fixes:**
  - "Saved" confirmation for rules.
  - The settings link opens the Configuration tab.
  - Tool activity labels for Prometheus, Loki, Tempo and more.
  - Tokens/s only when measurable.
  - The default context size (128k) is one of the sizes users can pick.
  - Deprecated Grafana APIs (`Select`, `config.apps`) replaced.

## 1.4.0

- **Symmetric tools:**
  - `get_current` returns what is open, including unsaved changes.
  - Dashboards, alert rules, contact points and silences each have `open_`, `create_` and `edit_` tools. There are also `open_explore` and `open_notification_policies`.
  - `create_`/`edit_` put the change in Grafana's own editor, unsaved, and the user saves.
- **The assistant never saves anything.** The Grafana LLM app's tools that write are not offered. The old Dashboard Mutation command tools (`dashboard_commands`, `dashboard_execute`) are replaced by `create_dashboard`/`edit_dashboard`: classic dashboard JSON, or JSON Patch for small changes.
- **Edits that keep what you didn't change:**
  - `edit_alert_rule` merges labels and annotations.
  - `edit_contact_point` merges integration changes by index.
  - `edit_silence` changes only the given fields.
- **"Attach what's on screen" button** in the composer: adds a snapshot of what's open to each message.
- **Navigation waits** until Grafana is really on the new page (it may be asking about unsaved changes), so a tool never edits the wrong thing.
- **Compatibility:** tested on Grafana 13.2, 13.3 and 13.4 with `dev/compat-test.sh`. See `docs/compatibility.md` for how each tool works and what to check when Grafana is upgraded.

## 1.3.1

- **Dashboard editing found the right commands:**
  - The list of live-editing commands is now read when needed, not when the message is sent. From a page without a dashboard it used to show only `RENDER_PLAN`, and the model ended up guessing command names.
  - `dashboard_commands` without arguments lists every available command with what it does. `new_dashboard` and `open_dashboard` wait for the dashboard and report its commands.
  - Planning-preview commands (`RENDER_PLAN`, `END_PLANNING`, `GET_PLAN`) are hidden.
  - Guidance points to `UPDATE_DASHBOARD_SETTINGS` (title, time range) and `GET_SPEC`/`APPLY_SPEC`.
  - Building a 5-panel dashboard went from 60 tool calls to 17.
- **Tool call limit:** raised from 25 to 50.
  - At the limit, the assistant answers once more without tools: what's done and what's left. A **Continue** button picks it up.
  - The conversation history stays valid (previously it could end with tool calls that had no results).
  - Repeating the exact same call three times in one answer adds a note to change approach.
- **The conversation stays visible:** when a tool navigates away from the full-page chat, the side chat opens on the new page.
- **Prompt tips:** for testing SQL with Grafana macros (`$__interval`, `$__timeGroupAlias`), and to set a time range that shows the data.

## 1.3.0

- **The user saves, as when editing by hand:** the assistant no longer saves dashboards.
  - It edits the open dashboard live, opening another dashboard first when needed. The user saves with Grafana's Save button.
  - New dashboards are built live on an unsaved new dashboard (`new_dashboard`).
  - The Grafana tool that saves dashboards (`update_dashboard`) isn't offered to the model, and save commands of the Dashboard Mutation API are refused.
- **Alert rule drafts:** `draft_alert_rule` opens Grafana's new alert rule form filled in (query, condition, folder, labels, contact point). The user reviews it and saves. Rules are saved directly only when the user explicitly asks.
- **Auto-compaction:** when a conversation passes 80% of the usable context, the older messages are summarized by the model (goals, decisions, numbers, IDs, working queries, what was changed), and the model continues from the summary plus the recent messages.
  - The chat keeps the full history, with a divider showing where the summary starts.
  - The context meter has a "Compact now" button.

## 1.2.0

- **Context size:** pick how large a context to use, per model. The choice is remembered.
  - When a conversation outgrows it, older tool results are shortened first, then the oldest messages are left out.
  - Sizes too small for the instructions and tool definitions are disabled.
- **Context meter** next to the send button. It shows how full the context is, and what fills it: instructions, organization rules, your rules, tool definitions, page context, conversation, tool results, screenshots.
  - The figures are estimates, corrected using the token counts the provider reports.
- **Per-model context settings for admins:** a context window (empty means read from the provider's model list) and a default context size.
- **Speed:** each answer shows tokens per second next to tokens and cost. Hovering shows input and output tokens (with reasoning), generation time, time to first token, the context used, and any trimming.

## 1.1.0

- **Multiple rules:** personal and organization rules are now lists. You can add, edit, delete, or turn off each rule. The earlier single block of text becomes one rule per line.
- **Looking at the screen:** a new tool, `look_at_dashboard`, screenshots the open dashboard, one panel, or the current page in the user's browser, so the model can see how things actually look. No image renderer is needed.
  - It's offered only for models marked **Images** in the configuration.
  - Screenshots go to the model for that answer only and aren't saved in the conversation history.
- **Fixes:**
  - A stray "0" appeared above user messages that had no context.
  - Prompts now use the user's Grafana timezone (or the browser's) instead of a fixed one.

## 1.0.0

First public release: a Grafana Assistant replacement under the official plugin ID that uses your own model provider (BYOK). It includes:
- the side chat and full-page chat
- Grafana tools from the Grafana LLM app
- live dashboard edits
- inline generation
- exposed components
- model and reasoning-effort controls
- personal rules and organization rules
