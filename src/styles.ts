import chartsCss from './charts/Charts.css'
import loadingCss from './charts/core/shells/LoadingCircle.css'
import projectsCss from './ProjectMode.css'
import trajectoryCss from './trajectory/trajectory.css'
import inspectorCss from './trajectory/inspector.css'
import mathCss from 'katex/dist/katex.min.css'
/**
 * Plugin styles, injected once. Uses the real Notes design tokens
 * (src/renderer/src/styles/tokens.css) so the assistant matches the app under
 * both light and dark themes — never invents variable names.
 */
const STYLE_ID = 'assistant-plugin-styles'

const CSS = `
.assistant-project-form { padding-top:14px; }
.assistant-project-form > .settings-description { margin-bottom:14px; }
.assistant-project-section { padding:18px 0; border-bottom:1px solid var(--border-light); }
.assistant-project-section-head { display:flex; align-items:center; gap:8px; margin-bottom:8px; color:var(--title-color); }
.assistant-project-section-head > svg { width:18px; height:18px; color:var(--text-secondary); flex:none; }
.assistant-project-section-head h4 { margin:0; font:inherit; font-weight:500; }
.assistant-project-section-head > button { margin-left:auto; }
.assistant-project-section > .settings-description { margin:0 0 12px; }
.assistant-project-section > textarea { min-height:140px; }
.assistant-project-empty { padding:14px; border:1px dashed var(--border-medium); border-radius:var(--radius-sm); color:var(--text-secondary); font-size:var(--small-font-size); }
.assistant-project-folder { display:flex; align-items:center; gap:10px; padding:10px 12px; border:1px solid var(--border-light); border-radius:var(--radius-sm); margin-top:6px; }
.assistant-project-folder > svg { flex:none; color:var(--text-secondary); }
.assistant-project-folder > div { flex:1; min-width:0; }
.assistant-project-folder strong, .assistant-project-folder span { display:block; overflow-wrap:anywhere; }
.assistant-project-folder strong { font-weight:500; }
.assistant-project-folder span { margin-top:3px; font-size:var(--smaller-font-size); color:var(--text-secondary); }
.assistant-project-manage { display:flex; gap:8px; padding-top:10px; }
.assistant-project-delete { color:var(--tint-red); }

.assistant-error-notice { width:100%; box-sizing:border-box; }
.assistant-error-notice details { margin-top:8px; }
.assistant-error-notice summary { cursor:pointer; color:var(--text-secondary); font-size:var(--smaller-font-size); }
.assistant-error-notice pre { max-height:160px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; font-size:var(--smaller-font-size); font-family:var(--mono-font); padding-top:8px; }

.assistant-connection-footer { display:flex; align-items:center; flex-wrap:wrap; gap:10px; padding:16px 0 20px; }
.assistant-connection-save { padding:7px 18px; border:1px solid var(--positive-color); border-radius:var(--radius-sm); background:var(--positive-color); color:var(--accent-button-text); font:inherit; cursor:pointer; }
.assistant-connection-save:disabled { opacity:.5; cursor:default; }
.assistant-connection-save:focus-visible { outline:2px solid var(--positive-color); outline-offset:3px; }
.assistant-connection-saved { color:var(--positive-color); font-size:var(--small-font-size); }
.assistant-connection-error { flex-basis:100%; margin:0; color:var(--tint-red); overflow-wrap:anywhere; font-size:var(--small-font-size); }

.assistant-panel { container-type:inline-size; container-name:assistant-sidebar; font-size:calc(var(--small-font-size) + 0.5px); line-height:1.45; display:flex; flex-direction:column; height:100%; min-height:0; min-width:0; box-sizing:border-box; }
.assistant-panel-head { flex:0 0 auto; margin:0; height:var(--app-bar-height); box-sizing:border-box; border-bottom:1px solid var(--border-light); padding:0 var(--space-3); }
.assistant-panel-head .panel-title { text-transform:none; letter-spacing:normal; font-size:inherit; font-weight:500; }
.assistant-sidebar-toolbar { display:flex; align-items:center; gap:6px; flex:0 0 auto; height:var(--app-bar-height); box-sizing:border-box; border-bottom:1px solid var(--border-light); padding:0 var(--space-3); color:var(--text-secondary); font-size:var(--small-font-size); }
.assistant-source-filters { display:flex; align-items:center; margin-left:auto; min-width:0; gap:4px; -webkit-app-region:no-drag; }
.assistant-source-filters .assistant-iconbtn { align-items:center; justify-content:center; padding:4px; font:inherit; flex:0 0 auto; border-radius:3px; }
.assistant-source-filters [aria-pressed="true"] { background:var(--hover-bg); color:var(--title-color); }
.assistant-sidebar-toolbar.search-field-row { padding:0 var(--search-field-inline-inset); }
.assistant-sidebar-toolbar > .search-field { flex:1; min-width:0; }
.assistant-sidebar-toolbar > .assistant-iconbtn { flex-shrink:0; }
.assistant-sidebar-empty { text-align:center; }
.assistant-mobile { display:flex; flex-direction:column; height:100%; min-height:0; min-width:0; color:var(--content-text); background:var(--surface-color-alt); font-size:var(--small-font-size); }
.assistant-mobile-content { flex:1; min-height:0; min-width:0; overflow:hidden; }
.assistant-mobile-list { height:100%; min-height:0; }
.assistant-mobile-list[hidden] { display:none; }
.assistant-mobile-head { display:flex; align-items:center; background:var(--container-color); }
.assistant-mobile-head .panel-title { font-size:inherit; font-weight:500; }
.assistant-mobile-head .assistant-iconbtn { width:24px; height:24px; box-sizing:border-box; }
.assistant-mobile-head .assistant-iconbtn svg { width:16px; height:16px; }
.assistant-mobile-sources { display:flex; align-items:center; gap:4px; }
.assistant-mobile :is(button, input):focus-visible { outline:2px solid var(--accent-color); outline-offset:-2px; }
.assistant-mobile .assistant-mobile-chat-head { display:grid; grid-template-columns:28px minmax(0,1fr) 28px; gap:4px; padding:0 6px; }
.assistant-mobile-chat-head .assistant-page-title-wrap { position:static; pointer-events:auto; min-width:0; }
.assistant-mobile-chat-actions { display:flex; align-items:center; justify-content:flex-end; gap:4px; }
.assistant-mobile-chat-head .assistant-iconbtn, .assistant-mobile-details-head .assistant-iconbtn { align-items:center; justify-content:center; width:28px; height:28px; box-sizing:border-box; }
.assistant-mobile .assistant-message-content { padding:14px 10px; gap:14px; }
.assistant-mobile .assistant-composer-dock { padding:8px; }
.assistant-mobile .assistant-channel-banner { padding:8px; gap:6px; }
.assistant-mobile .assistant-row-actions { opacity:1; }
.assistant-mobile .assistant-channel-row .assistant-row-actions { pointer-events:auto; }
.assistant-mobile-details { display:flex; flex-direction:column; height:100%; min-height:0; }
.assistant-mobile-details-head { display:flex; align-items:center; gap:8px; flex:none; height:var(--app-bar-height); box-sizing:border-box; padding:0 6px; border-bottom:1px solid var(--border-light); color:var(--title-color); }
.assistant-mobile-details-head > span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.assistant-mobile-details-body { flex:1; min-height:0; }
.assistant-mobile-details .right-panel-body { height:auto; overflow:visible; }
.assistant-sidebar-scroll { flex:1; min-height:0; overflow-y:auto; padding:5px; }
.assistant-thread-time { display:block; margin-top:1px; font-size:var(--smaller-font-size); color:var(--text-tertiary); line-height:1.4; font-variant-numeric:tabular-nums; }
.assistant-chat-section { display:flex; flex-direction:column; gap:2px; margin:0 0 20px; }
.assistant-chat-section h3 { display:flex; align-items:center; gap:6px; margin:0; min-height:24px; padding:16px 0 5px 10px; font-size:inherit; font-weight:400; color:var(--text-secondary); }
.assistant-thread-open { display:block; min-width:0; flex:1; width:100%; padding:4.5px 10px; border:none; background:none; color:inherit; font:inherit; text-align:left; cursor:pointer; border-radius:4px; }
.assistant-thread-line { display:flex; align-items:center; gap:5px; min-width:0; min-height:22px; }
.assistant-thread-line > svg { flex:0 0 auto; width:14px; height:14px; color:var(--text-secondary); }
.assistant-thread-project { flex:0 1 auto; min-width:0; max-width:35%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--text-secondary); }
.assistant-thread-preview { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; margin-top:1px; color:var(--text-secondary); font-size:var(--smaller-font-size); line-height:1.4; overflow-wrap:anywhere; }
.assistant-thread-preview :is(strong,b) { color:inherit; font-weight:600; }
.assistant-thread-preview code { color:inherit; background:none; padding:0; font-size:inherit; font-family:var(--mono-font); white-space:normal; }
.assistant-thread-preview mark { color:inherit; background:var(--accent-tint-bg); border-radius:2px; padding:0 1px; }
.assistant-thread-math { display:inline-block; max-width:100%; vertical-align:baseline; }
.assistant-thread-math .katex { font-size:1em; white-space:normal; }
.assistant-thread-row:has(> button:focus-visible) { outline:2px solid var(--accent-color); outline-offset:-2px; }
.assistant-panel .assistant-thread-row > button:focus-visible { outline:none; box-shadow:none; }
.assistant-row-actions { flex:0 0 auto; opacity:0; }
.assistant-panel .assistant-row-actions { padding:3px; }
.assistant-panel .assistant-row-actions svg { width:14px; height:14px; }
/* Every trailing icon of the panel sits on one column, centred 17px from its edge like the toolbar's. */
.assistant-chat-section h3 > .assistant-iconbtn { padding:5px; }
.assistant-chat-section h3 > .assistant-iconbtn svg { width:14px; height:14px; }
.assistant-thread-row:hover .assistant-row-actions, .assistant-thread-row:focus-within .assistant-row-actions, .assistant-project-tree-row:hover .assistant-row-actions, .assistant-project-tree-row:focus-within .assistant-row-actions { opacity:1; }
.assistant-thread-row.has-preview { align-items:flex-start; }
.assistant-thread-row:not(.assistant-channel-row) .assistant-row-actions { align-self:flex-start; margin-block:5.5px; }
.assistant-thread-row > .assistant-row-pin { margin-right:-4px; }
.assistant-row-pin[aria-pressed="true"] { color:var(--title-color); }
.assistant-pinned-section { margin-bottom:4px; }
.assistant-chat-section.assistant-pinned-section h3 { padding-top:12px; }
.assistant-ico { color:var(--text-secondary); flex:0 0 auto; }
.assistant-quick { display:flex; flex-direction:column; gap:6px; }
.assistant-quick-input, .assistant-composer-input, .assistant-input, .assistant-textarea, .assistant-select {
  background:var(--surface-color); color:var(--text-color); border:1px solid var(--border-medium);
  border-radius:var(--radius-sm); padding:6px 8px; font:inherit; resize:vertical; box-sizing:border-box; width:100%;
}
.assistant-select { width:auto; }
/* Model/parser pickers are the shared SelectField: it owns border, background
   and caret, so the plugin rule above must not also paint them. */
.assistant-input.select-field { width:100%; min-height:32px; padding:6px 8px; }
.assistant-textarea.assistant-mono { font-family:var(--mono-font); font-size:var(--smaller-font-size); }
.assistant-thread-list { flex:1; overflow-y:auto; display:flex; flex-direction:column; gap:2px; }
.assistant-thread-row { display:flex; align-items:center; justify-content:space-between; gap:6px;
  padding:0 2px 0 0; border-radius:4px; color:var(--title-color); }
.assistant-thread-row:hover { background:var(--hover-bg); }
.assistant-thread-row.active { background:color-mix(in srgb,var(--container-color) 90%,var(--title-color)); color:var(--title-color); }
.assistant-thread-working { display:inline-flex; flex:none; color:var(--text-muted); }
.assistant-thread-working svg { width:12px; height:12px; }
.assistant-thread-dot { display:inline-block; flex:0 0 8px; width:8px; height:8px; margin-left:auto; border-radius:50%; background:var(--info-color, #1d4ed8); }
.assistant-thread-dot.is-error { background:var(--negative-color); }
.assistant-thread-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; font-size:inherit; }
.assistant-channel-row { position:relative; padding:0; }
.assistant-channel-row .assistant-thread-title { flex:1; }
.assistant-channel-meta { display:flex; align-items:center; gap:8px; min-width:0; margin-top:1px; padding-right:24px; color:var(--text-tertiary); font-size:var(--smaller-font-size); line-height:1.4; }
.assistant-channel-identity { display:flex; align-items:center; gap:5px; flex:1; min-width:0; }
.assistant-channel-identity > span:last-child { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.assistant-channel-row .assistant-thread-line .assistant-thread-time { flex:0 0 auto; margin:0; white-space:nowrap; }
.assistant-channel-row .assistant-row-actions { position:absolute; right:6px; bottom:2px; pointer-events:none; }
.assistant-channel-row:hover .assistant-row-actions, .assistant-channel-row:focus-within .assistant-row-actions { pointer-events:auto; }
.assistant-thread-del { opacity:0; }
.assistant-thread-row:hover .assistant-thread-del { opacity:1; }
.assistant-empty, .assistant-welcome { color:var(--text-secondary); font-size:0.8125rem; padding:8px; }
.assistant-iconbtn { background:none; border:none; color:var(--text-secondary); cursor:pointer; padding:4px;
  border-radius:var(--radius-sm); display:inline-flex; }
.assistant-iconbtn:hover { background:var(--hover-bg); color:var(--text-color); }
.assistant-iconbtn:disabled { opacity:.4; cursor:default; background:none; color:var(--text-secondary); }
.assistant-btn { display:inline-flex; align-items:center; gap:6px; background:var(--accent-color); color:var(--accent-button-text);
  border:none; border-radius:var(--radius-sm); padding:6px 12px; cursor:pointer; font:inherit; }
.assistant-btn:disabled { opacity:.5; cursor:default; }
.assistant-btn-sm { padding:4px 10px; font-size:0.75rem; }
.assistant-activity-expand, .assistant-activity-body > .assistant-btn { align-self:flex-start; }
.assistant-btn-ghost { background:transparent; color:var(--text-secondary); border:1px solid transparent; }
.assistant-btn-ghost:hover:not(:disabled) { background:var(--hover-bg); color:var(--text-color); }
.assistant-stop { background:var(--container-color-alt); color:var(--text-color); border:1px solid var(--border-medium); }
.assistant-quiz-choices { display:flex; flex-wrap:wrap; gap:8px; margin:8px 0 4px; }
.assistant-quiz-choices .assistant-btn { min-width:44px; justify-content:center; }

.assistant-page { display:flex; flex-direction:column; height:100%; min-height:0; min-width:0; box-sizing:border-box; background:var(--surface-color-alt); color:var(--content-text);
  container-type:inline-size; container-name:assistant-page;
  /* One reading column: messages and the composer share its width and stay centred in a wide pane. */
  --reading-gutter:max(clamp(16px,4cqi,48px), calc((100cqi - 780px) / 2)); }
/* The message list scrolls in the host panel's own frame, outside .assistant-page, so it declares the gutter itself. */
.assistant-message-content { --reading-gutter:max(clamp(16px,4cqi,48px), calc((100cqi - 780px) / 2)); }
.assistant-page-head { position:relative; display:flex; align-items:center; justify-content:space-between; gap:12px;
  height:var(--app-bar-height); box-sizing:border-box; flex:0 0 auto; padding:0 calc(var(--plugin-actions-offset, 0px) + 18px) 0 18px; border-bottom:1px solid var(--border-light); background:var(--container-color-alt); }
.assistant-page-title-wrap { position:absolute; inset-inline:max(48px,calc(var(--plugin-navigation-offset, 0px) + 18px),calc(var(--plugin-actions-offset, 0px) + 18px)); top:0; bottom:0; min-width:0; display:flex; flex-direction:column; justify-content:center; align-items:center; gap:1px; text-align:center; pointer-events:none; }
.assistant-page-title { display:block; max-width:100%; font-weight:500; color:var(--title-color);
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap; line-height:1.25; }
.assistant-page-title-button, .assistant-page-title-input { box-sizing:border-box; height:calc(1.25em + 2px); margin:0; padding:1px 6px; border:0; border-radius:var(--radius-sm); background:transparent; font:inherit; font-weight:500; color:var(--title-color); line-height:1.25; pointer-events:auto; }
.assistant-page-title-button { cursor:text; }
.assistant-page-title-button:focus-visible { outline:none; box-shadow:none; background:transparent; }
.assistant-page-title-input { width:auto; min-width:4ch; max-width:100%; field-sizing:content; text-align:center; text-overflow:clip; background:transparent; caret-color:var(--accent-color); outline:none; box-shadow:none; user-select:text; }
.assistant-page-title-input:focus-visible { outline:none; box-shadow:none; }
.assistant-page-source-icon { width:25px; height:25px; flex:0 0 25px; margin-left:var(--plugin-navigation-offset, 0px); }
.assistant-page-head > .assistant-connection-indicator { margin-left:auto; }
.assistant-connection-dot, .assistant-connection-indicator { display:inline-block; width:6px; height:6px; flex:0 0 6px; border-radius:50%; background:var(--text-tertiary); }
.assistant-connection-dot, .assistant-connection-indicator.is-connected { background:var(--positive-color); }
.assistant-page-subtitle { font-size:0.6875rem; color:var(--text-tertiary); }
.assistant-live-pill { display:inline-flex; align-items:center; flex:0 0 auto; height:24px; padding:0 9px;
  border:1px solid var(--border-light); border-radius:999px; background:var(--surface-color); color:var(--text-secondary);
  font-size:0.75rem; }
.assistant-page :is(button, summary):focus-visible, .assistant-panel [role="button"]:focus-visible {
  outline:2px solid var(--accent-color); outline-offset:2px;
}
/* The greeting sits two thirds of the way up the empty chat: one part of the free height above it, two below. */
.assistant-welcome { flex:1 0 auto; display:grid; grid-template-rows:1fr auto 2fr; width:100%; max-width:520px; box-sizing:border-box; margin:0 auto; padding:var(--space-4) 0; text-align:center; }
.assistant-welcome > h2 { grid-row:2; }
.assistant-welcome h2 { margin:0; color:var(--title-color); font-size:var(--h2-font-size); font-weight:500; line-height:1.3; }
.assistant-starters { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:var(--space-2); margin-top:var(--space-4); }
.assistant-starter { display:flex; flex-direction:column; align-items:flex-start; gap:var(--space-3); padding:var(--space-3); text-align:left; font:inherit; color:var(--text-secondary); background:transparent; border:1px solid var(--border-light); border-radius:var(--radius-sm); cursor:pointer; }
.assistant-starter:hover:not(:disabled) { background:var(--hover-bg); color:var(--text-color); border-color:var(--border-medium); }
.assistant-starter:disabled { opacity:.5; cursor:default; }
.assistant-starter span { line-height:1.4; }
.assistant-page-controls { display:flex; align-items:center; gap:8px; flex:0 0 auto; }
.assistant-routebar { padding:4px 14px; font-size:0.6875rem; color:var(--text-secondary); border-bottom:1px solid var(--border-light); }
.assistant-route-reason { opacity:.7; }
.assistant-chat-body { position:relative; display:flex; flex-direction:column; flex:1; min-height:0; min-width:0; isolation:isolate; }
.assistant-messages { position:relative; flex:1; min-height:0; min-width:0; overflow:hidden; }
.assistant-message-content { min-height:100%; box-sizing:border-box; padding:18px var(--reading-gutter); display:flex; flex-direction:column; gap:16px; }
.assistant-composer-dock { position:relative; flex:0 0 auto; min-width:0; background:var(--surface-color-alt); }
.assistant-slash-menu { position:absolute; z-index:10; left:0; right:0; bottom:calc(100% + 8px); padding:6px; max-height:340px; overflow:auto; border:1px solid var(--border-light); border-radius:6px; background:var(--surface-raised); box-shadow:var(--shadow-md); }
.assistant-slash-menu > button { display:flex; align-items:center; gap:12px; width:100%; padding:10px 12px; border:0; border-radius:4px; text-align:left; color:var(--text-color); background:transparent; font:inherit; }
.assistant-slash-menu > button[aria-selected="true"], .assistant-slash-menu > button:hover { background:var(--hover-bg); }
.assistant-slash-menu > button > span:last-child { color:var(--text-secondary); font-size:var(--small-font-size); }
.assistant-plan-mode { display:inline-flex; align-items:center; gap:6px; color:var(--text-secondary); font-size:var(--small-font-size); white-space:nowrap; }
.assistant-plan-mode svg { width:16px; height:16px; }
.assistant-plan-review { display:flex; flex-wrap:wrap; align-items:center; gap:8px; position:relative; padding:10px 12px; margin-bottom:8px; border-radius:16px; background:var(--surface-raised); }
.assistant-plan-review > span { flex:1 1 100%; min-width:0; font-size:var(--small-font-size); color:var(--text-secondary); }
.assistant-plan-review > span:nth-child(2) { display:flex; flex-wrap:wrap; gap:4px; }
.assistant-plan-review > button:last-child { margin-left:auto; }
.assistant-composer-dock > .assistant-voice-entry { padding:0 var(--reading-gutter) 6px; }
.assistant-composer-dock > .assistant-voice-panel { margin:8px var(--reading-gutter); }
.assistant-composer-dock::before { content:''; position:absolute; pointer-events:none; height:40px; left:0; right:0; bottom:100%; background:linear-gradient(to bottom,transparent,var(--surface-color-alt)); }
.assistant-jump-latest { position:absolute; z-index:1; top:-46px; left:50%; transform:translateX(-50%); display:flex; align-items:center; justify-content:center; width:30px; height:30px; padding:0; border:1px solid var(--menu-glass-border); border-radius:50%; background:var(--menu-bg); color:var(--title-color); box-shadow:var(--menu-glass-shadow); cursor:pointer; transition:background-color .12s ease, transform .12s ease; }
.assistant-jump-latest svg { width:16px; height:16px; stroke-width:2.2; }
.assistant-jump-latest:hover { background:linear-gradient(var(--hover-bg-strong),var(--hover-bg-strong)),var(--menu-bg); }
.assistant-jump-latest:active { transform:translateX(-50%) scale(.94); }
.assistant-jump-latest:focus-visible { outline:2px solid var(--accent-color); outline-offset:2px; }
@media (prefers-reduced-motion: reduce) { .assistant-jump-latest { transition:none; } .assistant-jump-latest:active { transform:translateX(-50%); } }
.assistant-message-content.has-nav-marks { position:relative; }
.assistant-message-content.has-navigator { padding-left:max(44px, var(--reading-gutter)); }
.assistant-msg[data-nav-turn] { scroll-margin-top:12px; }
.assistant-nav-marks { position:absolute; inset:0; visibility:hidden; pointer-events:none; overflow:hidden; }
.assistant-nav-marks > span { position:absolute; left:0; width:1px; height:1px; }
.assistant-navigator { position:absolute; z-index:2; top:50%; left:14px; width:24px; transform:translateY(-50%); }
.assistant-navigator-lines { position:relative; height:100%; overflow-x:hidden; overflow-y:hidden; overscroll-behavior:contain; scrollbar-width:none; }
.assistant-navigator-lines[data-scrolls] { overflow-y:auto; mask-image:linear-gradient(to bottom, transparent 0, #000 16px, #000 calc(100% - 16px), transparent 100%); }
.assistant-navigator-lines::-webkit-scrollbar { display:none; }
.assistant-navigator-line { position:absolute; left:0; right:0; display:block; min-height:0; padding:0; border:0; border-radius:var(--radius-sm); background:transparent; cursor:pointer; }
.assistant-navigator-line::before { content:''; position:absolute; top:50%; left:2px; width:16px; height:2px; border-radius:1px; background:var(--text-tertiary); opacity:.55; transform:translateY(-50%) scaleX(.6); transform-origin:left center; transition:transform 140ms ease, opacity 140ms ease, background-color 140ms ease; }
.assistant-navigator-line[data-preview]::before { opacity:.9; background:var(--text-secondary); transform:translateY(-50%) scaleX(.85); }
.assistant-navigator-line[data-active]::before { opacity:1; background:var(--title-color); transform:translateY(-50%) scaleX(1); }
.assistant-navigator-line:focus-visible { outline:none; }
.assistant-navigator-line:focus-visible::before { opacity:1; background:var(--accent-color); transform:translateY(-50%) scaleX(1); }
.assistant-navigator-preview { position:absolute; z-index:3; top:0; box-sizing:border-box; max-width:calc(100% - 96px); padding:8px 10px; border:1px solid var(--input-elevated-border); border-radius:6px; background:var(--input-elevated-bg); box-shadow:var(--input-elevated-shadow); color:var(--content-text); font-family:var(--interface-font); font-size:var(--smaller-font-size); line-height:1.4; pointer-events:none; }
.assistant-navigator-prompt, .assistant-navigator-response { display:-webkit-box; overflow:hidden; -webkit-box-orient:vertical; overflow-wrap:anywhere; }
.assistant-navigator-prompt { -webkit-line-clamp:1; color:var(--title-color); font-weight:600; }
.assistant-navigator-response { margin-top:3px; -webkit-line-clamp:3; color:var(--text-secondary); }
@media (prefers-reduced-motion: reduce) { .assistant-navigator-line::before { transition:none; } }
.assistant-drop-overlay { position:absolute; inset:0; z-index:5; display:grid; place-items:center; pointer-events:none; background:color-mix(in srgb,var(--accent-color) 26%,transparent); }
.assistant-drop-overlay > span { padding:8px 14px; border-radius:var(--radius-lg); background:var(--accent-color); color:var(--accent-button-text); box-shadow:0 4px 20px #0003; font-size:var(--font-size); }
/* Inside the reading column assistant text + tool blocks start at its left edge,
   user bubbles hug its right edge. */
.assistant-msg { min-width:0; max-width:100%; display:flex; flex-direction:column; gap:4px; width:100%;
  }
.assistant-msg.mine { align-items:flex-end; }
.assistant-msg.theirs { align-items:flex-start; }
.assistant-bubble { width:100%; min-width:0; max-width:100%; overflow-wrap:break-word; word-break:break-word; color:var(--content-text); font-family:var(--body-font);
  font-size:0.875rem; line-height:1.55; background:transparent; padding:0; border-radius:0; border:none;
  -webkit-user-select:text; user-select:text; }
.assistant-msg.mine .assistant-bubble {
  background:var(--surface-raised); border:none;
  border-radius:5px; padding:7px 9px; max-width:85%; color:var(--content-text); box-sizing:border-box;
}
/* A plain sent message hugs its text: a hidden copy in the reading font sets the width, the host-drawn text fills it. */
.assistant-msg.mine .assistant-bubble.is-fit { display:grid; width:fit-content; }
.assistant-bubble.is-fit > * { grid-area:1 / 1; min-width:0; }
.assistant-bubble-sizer { visibility:hidden; height:0; overflow:hidden; padding-right:4px; white-space:pre-wrap; pointer-events:none; user-select:none;
  font-family:var(--markdown-font, var(--body-font)); font-size:var(--markdown-size, var(--text-font-size)); line-height:var(--markdown-line-height, 1.55); }
/* Copy + timestamp shown once, at the end of an assistant turn. The row reserves
   its height (placeholder) so revealing the controls on hover never shifts the
   layout below. */
.assistant-msg-meta { display:flex; align-items:center; gap:4px; min-height:20px; margin-top:0; padding:0; font-size:0.6875rem; line-height:1; }
/* My own (right-aligned) messages mirror the meta row → date then copy, copy nearest the edge. */
.assistant-msg.mine .assistant-msg-meta { flex-direction:row-reverse; }
.assistant-msg-meta > * { opacity:0; transition:opacity 120ms var(--ease-out); }
.assistant-msg.theirs .assistant-msg-meta > .assistant-copy-btn, .assistant-msg:hover .assistant-msg-meta > *, .assistant-msg-meta:focus-within > * { opacity:1; }
.assistant-copy-btn { display:inline-flex; align-items:center; justify-content:center; width:20px; height:20px; min-width:20px; min-height:20px;
  padding:0; border:none; border-radius:var(--radius-sm); background:transparent; color:var(--text-secondary); cursor:pointer;
  transition:background 120ms var(--ease-out), color 120ms var(--ease-out); }
.assistant-copy-btn:hover { background:var(--hover-bg); color:var(--text-color); }
.assistant-copy-btn:focus { outline:none; }
.assistant-copy-btn:focus-visible { outline:2px solid var(--accent-color); outline-offset:1px; }
.assistant-msg-meta .assistant-copy-btn > .assistant-copy-icon { width:12px; height:12px; flex:0 0 12px; }
.assistant-msg-meta .assistant-msg-time { font-size:inherit; line-height:1; color:var(--text-secondary); user-select:none; }
.assistant-wikilink { color:var(--accent-color); text-decoration:none;
  cursor:pointer; font-weight:500; }
.assistant-wikilink:hover { background:var(--accent-tint-bg); }
/* Message prose renders in the host's embedded reading view, which only receives this class and these styles.
   Explicit white-space:normal guards against any outer pre-wrap turning HTML block newlines into blank lines,
   and gives chat replies a crisp, scannable vertical rhythm while keeping theme font tokens and code sizes. */
.md-embedded.assistant-message-markdown :is(.md-note, .markdown-body) {
  white-space:normal;
  --md-note-font:var(--markdown-font, var(--body-font)); --md-note-size:var(--markdown-size, var(--text-font-size));
  --md-note-line:var(--markdown-line-height, 1.55); --md-block-gap:0.7em;
  --md-heading-gap:1.05em; --md-list-gap:0.28em; --markdown-heading-spacing:1.05em;
  --markdown-h1-size:1.35em; --markdown-h2-size:1.2em; --markdown-h3-size:1.08em; --markdown-h4-size:1em; --markdown-h5-size:0.95em; --markdown-h6-size:0.9em;
  --markdown-mono-size:unset; --markdown-inline-code-size:unset; --markdown-table-size:unset;
}
.md-embedded.assistant-message-markdown .md-reading { font-family:var(--md-note-font); font-size:var(--md-note-size); line-height:var(--md-note-line); white-space:normal; }
.md-embedded.assistant-message-markdown .markdown-body > :first-child,
.md-embedded.assistant-message-markdown .markdown-body > .md-reading-chunk:first-child > :first-child { margin-top:0; }
.md-embedded.assistant-message-markdown .markdown-body > :last-child,
.md-embedded.assistant-message-markdown .markdown-body > .md-reading-chunk:last-child > :last-child { margin-bottom:0; }
.md-embedded.assistant-message-markdown .markdown-body :is(h1, h2, h3, h4, h5, h6) { margin-bottom:0.35em; }
.md-embedded.assistant-message-markdown .markdown-body p:has(+ :is(ul, ol)) { margin-bottom:0.35em; }
.md-embedded.assistant-message-markdown .markdown-body :is(ul, ol) { padding-left:1.45em; }
.md-embedded.assistant-message-markdown .markdown-body .is-loose > li + li { margin-top:0.45em; }
.md-embedded.assistant-message-markdown .markdown-body li > p { margin:0.35em 0 0; }
.md-embedded.assistant-message-markdown .markdown-body .code-block { margin:0.75em 0; }
.md-embedded.assistant-message-markdown .markdown-body .code-block:first-child { margin-top:0; }
.md-embedded.assistant-message-markdown .markdown-body .code-block:last-child { margin-bottom:0; }
.md-embedded.assistant-message-markdown .markdown-body hr { margin:1em 0; }
.assistant-bubble-image { display:block; max-width:100%; max-height:320px; margin:6px 0 2px; border-radius:var(--radius);
  border:1px solid var(--border-light); cursor:pointer; }
.assistant-bubble-image:hover { border-color:var(--accent-color); }
.assistant-attach-cards { display:flex; flex-wrap:nowrap; gap:8px; min-width:0; padding:4px 4px 0; overflow-x:auto; overflow-y:hidden; scrollbar-width:thin; }
.assistant-attach-card { position:relative; flex:0 0 auto; width:88px; height:88px; box-sizing:border-box; overflow:hidden; border:1px solid var(--border-light); border-radius:4px; background:var(--container-color-alt); color:var(--text-secondary); font-size:var(--smaller-font-size); }
.assistant-attach-card > img { display:block; width:100%; height:100%; object-fit:cover; }
.assistant-attach-card-file { display:flex; flex-direction:column; justify-content:center; gap:6px; height:100%; box-sizing:border-box; padding:8px; min-width:0; }
.assistant-attach-card-file > svg { width:18px; height:18px; flex:0 0 auto; }
.assistant-attach-card-file > span { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:3; overflow:hidden; overflow-wrap:anywhere; line-height:1.3; }
.assistant-attach-card-remove { position:absolute; top:4px; right:4px; display:inline-flex; align-items:center; justify-content:center; width:20px; height:20px; padding:0; border:1px solid var(--input-elevated-border); border-radius:50%; background:var(--input-elevated-bg); color:var(--content-text); cursor:pointer; }
.assistant-attach-card-remove svg { width:12px; height:12px; }
.assistant-attach-card-remove:hover { background:linear-gradient(var(--hover-bg-strong),var(--hover-bg-strong)),var(--input-elevated-bg); }
.assistant-attach-card-remove:focus-visible { outline:2px solid var(--accent-color); outline-offset:1px; }
.assistant-message-files { display:flex; flex-wrap:wrap; gap:6px; max-width:100%; justify-content:flex-end; }
.assistant-attachment-warning { display:flex; align-items:center; gap:4px; color:var(--negative-color); font-size:var(--smaller-font-size); }
.assistant-attach-btn { display:inline-flex; align-items:center; justify-content:center; width:28px; height:28px; flex:0 0 auto;
  border-radius:var(--radius-sm); border:none; background:transparent; color:var(--text-secondary); cursor:pointer; }
.assistant-attach-btn:hover:not(:disabled) { color:var(--title-color); background:var(--hover-bg); }
.assistant-attach-btn:disabled { opacity:.4; cursor:default; }

.assistant-perm { position:static; display:inline-flex; flex:0 1 auto; min-width:0; }
.assistant-hand-btn { display:inline-flex; align-items:center; justify-content:center; height:28px; flex:0 1 auto; min-width:0;
  gap:var(--space-2); padding:0 var(--space-2); width:auto; max-width:100%; border-radius:var(--radius-lg); border:none; background:transparent; color:var(--content-text); font:inherit; font-size:var(--font-size); cursor:pointer; }
.assistant-hand-btn:hover:not(:disabled), .assistant-hand-btn.is-open { background:var(--hover-bg-strong); }
.assistant-hand-btn:disabled { opacity:.4; cursor:default; }
/* Self-contained chrome — intentionally NOT sharing .assistant-menu, whose
   position:fixed (declared later in this sheet) would override these and push the
   popover off-screen, and whose button/svg rules would out-specify the perm items. */
.assistant-perm-menu { position:absolute; bottom:100%; left:0; margin-bottom:6px; min-width:240px; max-width:300px;
  z-index:1001; padding:4px; background:var(--surface-color); border:1px solid var(--border-light);
  border-radius:var(--radius); box-shadow:0 4px 16px rgba(0,0,0,.12); }
.assistant-perm-item { display:flex; align-items:center; gap:9px; width:100%; padding:7px 9px; background:none;
  border:none; border-radius:12px; color:var(--content-text); font:inherit; text-align:left; cursor:pointer; }
.assistant-perm-item:hover, .assistant-perm-item:focus-visible { background:var(--hover-bg-strong); outline:none; }
.assistant-perm-ico { display:inline-flex; flex:0 0 auto; margin-top:0; color:var(--content-muted); }
.assistant-perm-ico svg { width:15px; height:15px; }
.assistant-perm-chevrons { font-size:15px; line-height:1; font-weight:700; width:15px; justify-content:center; }
.assistant-perm-text { display:flex; flex-direction:column; gap:2px; min-width:0; flex:1; }
.assistant-perm-label { font-size:var(--font-size); font-weight:400; color:inherit; }
.assistant-perm-desc { font-size:var(--small-font-size); line-height:1.35; color:var(--content-muted); white-space:normal; }
.assistant-perm-check { width:14px; height:14px; flex:0 0 auto; margin-top:0; color:inherit; }
.assistant-perm-item.is-danger .assistant-perm-ico,
.assistant-perm-item.is-danger .assistant-perm-label,
.assistant-perm-item.is-danger .assistant-perm-desc,
.assistant-perm-item.is-danger .assistant-perm-check,
.assistant-hand-btn.is-danger { color:var(--warning-strong-color); }
.assistant-permission-label { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.assistant-hand-btn svg { flex:0 0 auto; }
.assistant-streaming { position:relative; }
.assistant-bubble.assistant-streaming { white-space:pre-wrap; font-family:var(--markdown-font, var(--body-font)); font-size:var(--markdown-size, var(--text-font-size)); line-height:var(--markdown-line-height, 1.55); }
.assistant-stream-caret { display:inline-block; width:6px; height:1.1em; margin-left:2px; vertical-align:-2px;
  border-right:2px solid var(--accent-color); animation:assistant-stream-blink 1s steps(2,start) infinite; }
.assistant-run-status { width:100%; align-self:flex-start; display:flex; align-items:flex-start;
  padding:4px 0; color:var(--text-secondary); animation:assistant-message-in 180ms var(--ease-out); }
.assistant-run-label { color: var(--text-tertiary); font-size:0.8125rem; font-weight: 400; }
.assistant-run-sub { display: none; }
.assistant-think-dots::after {
  content: '';
  animation: assistant-think-dots 1.2s steps(4, end) infinite;
}
@keyframes assistant-think-dots {
  0%   { content: ''; }
  25%  { content: '.'; }
  50%  { content: '..'; }
  75%  { content: '...'; }
  100% { content: ''; }
}
@keyframes assistant-message-in { from { opacity:0; transform:translateY(4px); } to { opacity:1; transform:translateY(0); } }
@keyframes assistant-stream-blink { 0%,45% { opacity:1; } 46%,100% { opacity:0; } }
.assistant-tg-ico { color:#2aabee; flex:0 0 auto; }
.assistant-wa-ico { color:#25d366; flex:0 0 auto; }
.assistant-activity { width:100%; align-self:flex-start; color:var(--text-secondary);
  }
/* Group an assistant turn (text + tool steps + more text) tightly, while the
   16px flex gap still separates distinct user/assistant turns. */
.assistant-msg.theirs + .assistant-activity,
.assistant-activity + .assistant-activity,
.assistant-activity + .assistant-msg.theirs { margin-top:-8px; }
.assistant-activity summary { list-style:none; display:flex; align-items:flex-start; gap:7px; min-height:22px;
  padding:2px 0; border:none; border-radius:0; background:transparent; cursor:pointer; user-select:none;
  box-sizing:border-box; }
.assistant-activity-text { display:flex; flex-direction:row; align-items:baseline; gap:5px; min-width:0; flex:1; }
.assistant-activity summary::-webkit-details-marker { display:none; }
.assistant-activity summary:hover .assistant-activity-title { color:var(--title-color); }
.assistant-activity[open] summary { border:none; border-radius:0; }
.assistant-activity-caret { width:12px; height:12px; margin-top:3px; flex:0 0 auto; color:var(--text-tertiary); transition:transform var(--duration-fast) var(--ease-out); }
.assistant-activity[open] .assistant-activity-caret { transform:rotate(90deg); }
/* Title never shrinks (shown in full); only the parenthetical meta ellipsizes.
   max-width:100% caps the title so that IF it alone exceeds the row it still
   ellipsizes instead of overflowing — at which point the meta is squeezed to 0. */
.assistant-activity-title { flex:0 0 auto; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  color:var(--text-tertiary); font-size:0.78125rem; font-weight:400; }
.assistant-activity-meta { min-width:0; flex:0 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  color:var(--text-tertiary); font-size:0.75rem; }
.assistant-activity-body { position:relative; display:flex; flex-direction:column; gap:0; padding:4px 0 2px 26px;
  border:none; border-radius:0; background:transparent; }
.assistant-activity-step { position:relative; padding:6px 0 11px 6px; border:none; border-radius:0; background:transparent; }
/* Connector runs icon-center → next-icon-center: only downward from each node, so
   no line ever sits above the first icon, and the last node (Done) has none below.
   left:-14px aligns to the icon center; top/bottom:15px is the 16px icon's half-height. */
.assistant-activity-step:not(:last-child)::before { content:''; position:absolute; left:-14px; top:15px; bottom:-15px;
  width:1px; background:var(--border-medium); }
.assistant-activity-step-head { display:flex; align-items:center; gap:8px; min-width:0; }
.assistant-activity-step-ico { position:absolute; left:-22px; top:7px; width:16px; height:16px;
  display:inline-flex; align-items:center; justify-content:center; flex:0 0 auto; color:var(--text-tertiary);
  background:var(--container-color-alt); }
.assistant-activity-step-ico svg { width:13px; height:13px; }
.assistant-activity-step-title { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  color:var(--title-color); font-size:0.78125rem; font-weight:600; }
/* Terminal "Done" node — a quiet end-cap; the check inherits the same gray
   (--text-tertiary) and 13px size as every other step glyph, so it blends in. */
.assistant-activity-done .assistant-activity-step-title { color:var(--text-secondary); font-weight:500; }
.assistant-activity-args { margin:7px 0 0; padding:8px; max-height:180px; overflow:auto; border:1px solid var(--border-light);
  border-radius:var(--radius-sm); background:var(--container-color-alt); color:var(--text-secondary); white-space:pre-wrap;
  word-break:break-word; font:11px/1.45 var(--mono-font); }
.assistant-activity-output { margin-top:5px; padding:0; max-height:240px; overflow:auto; border:none; border-radius:0;
  background:transparent; color:var(--text-secondary); white-space:pre-wrap; word-break:break-word;
  font-size:0.78125rem; line-height:1.5; }
.assistant-approval { align-self:stretch; background:var(--accent-tint-bg); border:1px solid var(--accent-color);
  border-radius:var(--radius-sm); padding:10px 12px; display:flex; flex-direction:column; gap:8px; }
.assistant-approval-text { color:var(--text-color); font-size:0.8125rem; }
.assistant-approval-target { color:var(--text-secondary); }
.assistant-approval-args { margin:6px 0 0; padding:8px 10px; border-radius:var(--radius-sm); background:var(--container-color-alt);
  font-family:var(--mono-font); font-size:var(--smaller-font-size); color:var(--text-secondary); white-space:pre-wrap; word-break:break-word; }
.assistant-approval-actions { display:flex; flex-wrap:wrap; gap:8px; }
.assistant-approval-details > summary { cursor:pointer; font-size:0.75rem; color:var(--text-secondary); }
.assistant-btn-danger { background:var(--negative-color); color:var(--accent-button-text); }
.assistant-btn-ghost.assistant-btn-danger { background:transparent; color:var(--negative-color); }
/* Temporary permission bypass ("dangerous mode") — always-visible elevated state. */
.assistant-danger-chip { display:inline-flex; align-items:center; gap:4px; padding:3px 9px; border-radius:999px;
  border:1px solid var(--accent-color); background:var(--accent-tint-bg); color:var(--accent-color);
  font-size:0.6875rem; font-weight:600; cursor:pointer; }
.assistant-danger-chip:hover { background:var(--accent-color); color:var(--accent-button-text); }
.assistant-danger-warning { display:flex; align-items:center; gap:8px; padding:6px 10px; border-radius:var(--radius);
  background:var(--accent-tint-bg); border:1px solid var(--accent-color); color:var(--accent-color);
  font-size:0.75rem; font-weight:600; }
.assistant-danger-off { margin-left:auto; padding:2px 8px; border-radius:var(--radius-sm); border:1px solid var(--accent-color);
  background:transparent; color:var(--accent-color); font:inherit; font-size:0.6875rem; cursor:pointer; }
.assistant-danger-off:hover { background:var(--accent-color); color:var(--accent-button-text); }
.assistant-composer { position:relative; display:flex; flex-direction:column; gap:6px; margin:10px var(--reading-gutter) 6px;
  flex:0 0 auto; min-width:0; box-sizing:border-box; padding:4px; border:1px solid var(--input-elevated-border); border-radius:6px; background:var(--input-elevated-bg); box-shadow:var(--input-elevated-shadow); }
.assistant-composer:focus-within { outline:none; }
.assistant-composer-row { display:flex; align-items:flex-end; gap:4px; min-width:0; }
.assistant-composer-input { flex:1 1 auto; width:auto; min-width:0; border:none; background:transparent; padding:6px 4px; resize:none; box-sizing:border-box;
  color:var(--content-text); font:var(--font-size)/1.45 var(--interface-font); line-height:1.45; min-height:32px; max-height:172px; overflow-y:auto; }
.assistant-composer-input:focus { outline:none; box-shadow:none; }
.assistant-composer-input::placeholder { color:var(--input-elevated-placeholder); opacity:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.assistant-composer-right { display:flex; align-items:center; justify-content:flex-end; flex:0 0 auto; gap:4px; min-width:0; }
.assistant-harness-select { width:130px; min-width:65px; max-width:100%; flex:0 1 130px; }
.assistant-harness-field { width:100%; min-width:0; border:0; background:transparent; padding:3px; color:var(--text-secondary); font-size:var(--small-font-size); }
.assistant-harness-field:hover { background:var(--hover-bg); color:var(--text-color); }
.assistant-composer-meta { display:flex; align-items:center; justify-content:flex-end; flex-wrap:nowrap; gap:12px; min-width:0; margin:0 calc(var(--reading-gutter) + 10px) 10px; color:var(--content-text); font-size:0.75rem; }
.assistant-composer-meta > * { flex:0 0 auto; }
.assistant-composer-meta > .assistant-perm { width:calc(42px + 5.6 * 0.75rem); }
/* The host draws the access label; inside its widget only these rules apply: the line's text size, the whole label and no chevron. */
.plugin-access-control--compact { align-items:flex-end; }
.plugin-access-control--compact .select-field { min-height:22px; padding-block:0; font-size:0.75rem; }
.plugin-access-control--compact .select-field-value { overflow:visible; text-overflow:clip; white-space:nowrap; }
.plugin-access-control--compact .select-field-icon svg { width:13px; height:13px; }
.plugin-access-control--compact .select-field-caret { display:none; }
.assistant-composer-meta > .assistant-perm.is-icon-only { width:28px; }
.assistant-model-label { display:inline-flex; align-items:baseline; gap:6px; flex:0 1 auto; min-width:0; max-width:260px; padding:2px; border:0; border-radius:var(--radius-sm); background:transparent; color:var(--content-text); font:inherit; white-space:nowrap; cursor:pointer; }
.assistant-model-label:hover:not(:disabled), .assistant-model-label[aria-expanded="true"] { color:var(--title-color); }
.assistant-model-label:focus-visible { outline:2px solid var(--accent-color); outline-offset:2px; }
.assistant-model-label:disabled { opacity:.5; cursor:default; }
.assistant-model-name { min-width:0; overflow:hidden; text-overflow:ellipsis; }
.assistant-model-effort { flex:0 0 auto; color:var(--content-muted); }
.assistant-route-caption { font-size:0.6875rem; color:var(--text-secondary); opacity:.8; overflow:hidden;
  text-overflow:ellipsis; white-space:nowrap; min-width:0; }
.assistant-send-round { flex:0 0 auto; display:inline-flex; align-items:center; justify-content:center; box-sizing:border-box;
  width:32px; height:32px; padding:0; border-radius:var(--radius-sm); border:none; background:transparent; color:var(--content-text); cursor:pointer; }
.assistant-send-round:disabled { opacity:.4; cursor:default; }
.assistant-send-round svg { width:20px; height:20px; }
.assistant-send-round:hover:not(:disabled) { background:var(--hover-bg-strong); }
.assistant-send-round.assistant-send-stop { background:var(--button-contrast-bg); color:var(--button-contrast-text); }
.assistant-send-round.assistant-send-stop svg { width:16px; height:16px; }
.assistant-send-stop rect { fill:currentColor; stroke:none; }
.assistant-send-round.assistant-send-stop:hover { filter:brightness(.9); }

.assistant-channel-banner { display:flex; align-items:center; gap:8px; margin:10px var(--reading-gutter) 16px; padding:9px 10px;
  border:1px solid var(--border-light); border-radius:var(--radius-sm); background:var(--container-color); color:var(--text-secondary); font-size:0.78125rem;
  min-width:0; }
.assistant-channel-banner > svg { width:20px; height:20px; flex:0 0 20px; }
.assistant-channel-banner > div { display:grid; gap:3px; min-width:0; }
.assistant-channel-banner span { overflow-wrap:anywhere; min-width:0; }
.assistant-channel-banner span + span { font-size:var(--smaller-font-size); color:var(--text-tertiary); }
/* Width-responsive layout keyed to the chat's OWN width (container query), so a
   narrow pane / sidebar reflows the same as a narrow window — a viewport @media
   can't see a narrow pane inside a wide window. cqi units track inline size too. */
@container assistant-page (max-width:720px) {
  .assistant-message-content { padding:14px 12px; }
  .assistant-msg, .assistant-msg.mine, .assistant-activity, .assistant-run-status { max-width:100%; width:auto; }
  .assistant-activity-meta { max-width:100%; }
  .assistant-composer, .assistant-channel-banner { margin-left:12px; margin-right:12px; }
  .assistant-composer-meta { margin-left:22px; margin-right:22px; }
}

/* Phone-width tier: squeeze chrome so nothing clips at sidebar widths. */
@container assistant-page (max-width:460px) {
  .assistant-page-head { padding:0 calc(var(--plugin-actions-offset, 0px) + 12px) 0 12px; gap:8px; }
  .assistant-message-content { padding:12px 10px; gap:10px; }
  .assistant-msg, .assistant-msg.mine, .assistant-activity, .assistant-run-status { max-width:100%; }
  .assistant-bubble { font-size:0.8125rem; }
  .assistant-msg.mine .assistant-bubble { padding:6px 8px; border-radius:5px; max-width:92%; }
  .assistant-composer { margin-left:10px; margin-right:10px; }
  .assistant-channel-banner { margin-left:10px; margin-right:10px; }
  .assistant-composer-meta { margin-left:18px; margin-right:18px; gap:8px; }
  .assistant-model-effort, .assistant-permission-label { display:none; }
  .assistant-attach-card { width:64px; height:64px; }
  .assistant-route-caption { display:none; }
  .assistant-welcome { padding:var(--space-3) 0; }
  .assistant-starters { grid-template-columns:1fr; }
  .assistant-starter { flex-direction:row; align-items:center; gap:var(--space-2); }
  .assistant-perm-menu { min-width:200px; }
}

/* Fallback for engines without container-query support: track the viewport. */
@supports not (container-type:inline-size) {
  @media (max-width:720px) {
    .assistant-message-content { padding:14px 12px; }
    .assistant-msg, .assistant-msg.mine, .assistant-activity, .assistant-run-status { max-width:100%; width:auto; }
    .assistant-activity-meta { max-width:100%; }
    .assistant-composer, .assistant-channel-banner { margin-left:12px; margin-right:12px; }
    .assistant-composer-meta { margin-left:22px; margin-right:22px; }
  }
}

@media (prefers-reduced-motion:reduce) {
  .assistant-msg, .assistant-activity, .assistant-run-status { animation:none; }
  .assistant-stream-caret { animation:none; }
}

.assistant-thread-group-label { display:flex; align-items:center; gap:6px; margin:10px 4px 2px; padding:0 4px;
  font-size:0.6875rem; font-weight:600; letter-spacing:.02em; color:var(--text-secondary); }

.assistant-source-btn { background:none; border:none; border-radius:var(--radius-sm); padding:4px; cursor:pointer;
  color:var(--text-secondary); display:inline-flex; align-items:center; justify-content:center; }
.assistant-source-btn:hover { background:var(--hover-bg); color:var(--text-color); }
.assistant-source-btn.active { background:var(--hover-bg); }
.assistant-source-btn.active.assistant-tg-btn { color:#2aabee; }
.assistant-source-btn.active.assistant-wa-btn { color:#25d366; }
.assistant-source-btn.active:not(.assistant-tg-btn):not(.assistant-wa-btn) { color:var(--accent-color); }

.assistant-thread-rename { flex:1 1 auto; min-width:0; width:100%; height:22px; margin:0; padding:0; border:0; border-radius:0; background:transparent;
  color:var(--title-color); caret-color:var(--accent-color); font:inherit; line-height:22px; outline:none; box-shadow:none; box-sizing:border-box; user-select:text; }
.assistant-thread-open.is-renaming { cursor:text; }
.assistant-panel .assistant-thread-rename:focus-visible { outline:none; box-shadow:none; }

.assistant-instruction-list .settings-list-sub { white-space:normal; line-height:1.5; }
.assistant-instruction-editor { display:flex; flex-direction:column; gap:12px; min-width:0; padding:8px 0 16px; }
.assistant-instruction-editor > .settings-description { margin:0; line-height:1.5; }
.assistant-instruction-label { display:flex; flex-direction:column; gap:8px; font-size:var(--small-font-size); color:var(--text-secondary); }
.assistant-instruction-text { box-sizing:border-box; width:100%; min-height:260px; max-height:520px; resize:vertical; padding:12px; border:1px solid var(--border-light); border-radius:4px; background:var(--bg-primary); color:var(--text-primary); font:inherit; line-height:1.6; }
.assistant-instruction-text:focus-visible { outline:2px solid var(--accent-color); outline-offset:2px; }
.assistant-instruction-actions, .assistant-instruction-source, .assistant-instruction-link { display:flex; align-items:center; gap:8px; min-width:0; }
.assistant-instruction-actions, .assistant-instruction-source { flex-wrap:wrap; }
.assistant-instruction-count { margin-left:auto; color:var(--text-secondary); font-size:var(--small-font-size); }
.assistant-instruction-source { border-top:1px solid var(--border-light); padding-top:10px; color:var(--text-secondary); font-size:var(--small-font-size); }
.assistant-instruction-source > span { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.assistant-instruction-links { color:var(--text-secondary); font-size:var(--small-font-size); }
.assistant-instruction-links summary { cursor:pointer; padding:4px 0; }
.assistant-instruction-link { margin-top:6px; }
.assistant-instruction-name > * { width:100%; }
.assistant-instruction-name input { width:100%; box-sizing:border-box; }
.assistant-instruction-link > span { flex:1; overflow-wrap:anywhere; }
.assistant-instruction-link > :first-child { min-width:0; flex:1; }
.assistant-instruction-path { font-size:var(--small-font-size); color:var(--text-secondary); overflow-wrap:anywhere; }
.assistant-property-section { border-bottom:1px solid var(--border-light); }
.assistant-property-heading { display:flex; align-items:center; gap:8px; width:100%; min-height:38px; padding:6px 2px; border:0; background:transparent; color:var(--text-primary); font:inherit; font-size:var(--small-font-size); text-align:left; cursor:pointer; border-radius:3px; }
.assistant-property-heading:hover { background:var(--hover-bg); }
.assistant-property-heading > svg { width:14px; height:14px; flex-shrink:0; transition:transform 120ms ease; }
.assistant-property-heading > svg.expanded { transform:rotate(90deg); }
.assistant-property-body { padding:0 0 10px; min-width:0; }
.assistant-instruction-editor.compact { gap:8px; padding-bottom:0; }
.assistant-instruction-editor.compact .assistant-instruction-text { min-height:160px; padding:8px; }
.assistant-instruction-editor.compact .settings-description { font-size:var(--small-font-size); }
.assistant-attachment-defaults > .settings-row-control { width:100%; }
.assistant-settings > .settings-section + .settings-section { margin-top:var(--space-4); }
.assistant-settings > .settings-listpage + .settings-section > .settings-label:first-child { margin-top:0; }
.assistant-settings .settings-section > .settings-description, .assistant-settings .assistant-list-note { margin:0; color:var(--text-secondary); font-size:var(--small-font-size); line-height:1.5; }
.assistant-settings .assistant-list-note { padding:10px 14px; border-bottom:1px solid var(--border-light); }
.assistant-connection-state { display:inline-flex; align-items:center; gap:8px; }
.assistant-readonly-value { min-width:0; color:var(--text-secondary); font-size:var(--small-font-size); overflow-wrap:anywhere; user-select:text; }
.settings-row-control > .assistant-native-field { flex:1 1 150px; width:auto; min-width:0; }
.assistant-preference-control { gap:6px; }
.assistant-preference-stack { display:flex; flex-direction:column; gap:6px; width:min(320px,50%); min-width:min(180px,50%); }
.assistant-preference-stack > .settings-row-control { width:100%; min-width:0; }
.assistant-settings button > span:has(> svg) { display:inline-flex; align-items:center; justify-content:center; gap:6px; }
.assistant-settings button svg { width:16px; height:16px; flex-shrink:0; }
.assistant-danger-row { margin-top:var(--space-4); padding-bottom:var(--space-4); border-top:1px solid var(--border-light); }
.assistant-settings { padding:4px 0; color:var(--text-color); }
.assistant-settings:has(> .settings-listpage) { padding-block:0; }
.assistant-settings .settings-list > .assistant-empty { padding-inline:10px; }
.assistant-settings > .settings-label { font-size:var(--small-font-size); color:var(--text-secondary); margin:var(--space-3) 0 var(--space-2); }
.assistant-empty { color:var(--text-secondary); font-size:0.8125rem; padding:10px 2px; }
.assistant-error-notice { display:flex; align-items:flex-start; gap:10px; box-sizing:border-box; width:100%; padding:12px; margin:10px 0; border:1px solid color-mix(in srgb,var(--tint-red-text) 35%,transparent); border-radius:5px; background:var(--tint-red-bg); color:var(--tint-red-text); font-size:var(--small-font-size); line-height:1.5; }
.assistant-error-notice > svg { flex:0 0 16px; width:16px; height:16px; margin-top:2px; }
.assistant-error-notice-content { flex:1; min-width:0; }
.assistant-error-notice-content > strong { display:block; font-weight:600; color:var(--tint-red-text); }
.assistant-error-notice-content > p { margin:3px 0 0; color:var(--text-color); white-space:pre-wrap; overflow-wrap:anywhere; }
.assistant-set-err { color:var(--tint-red-text); }

/* Chat-row context menu (right-click: Rename / Pin / Clear / Delete). */
.assistant-menu { position:fixed; z-index:1000; min-width:180px; padding:4px;
  background:var(--surface-color); border:1px solid var(--border-light); border-radius:var(--radius);
  box-shadow:0 4px 16px rgba(0,0,0,.12); }
.assistant-menu button { display:flex; align-items:center; gap:8px; width:100%; padding:5px 8px;
  background:none; border:none; border-radius:var(--radius-sm); color:var(--text-color); font:inherit; font-size:0.8125rem;
  cursor:pointer; text-align:left; }
.assistant-menu button:hover { background:var(--hover-bg); }
.assistant-menu button.danger { color:var(--tint-red-text, #b91c1c); }
.assistant-menu button svg { width:13px; height:13px; flex-shrink:0; color:var(--text-tertiary); }
.assistant-menu button.danger svg { color:inherit; }
.assistant-menu-sep { height:1px; margin:4px 6px; background:var(--border-light); }

/* Small pin glyph shown inline in pinned chat rows. */
.assistant-thread-pin { display:inline-flex; width:11px; height:11px; flex:0 0 auto;
  color:var(--text-tertiary); margin-right:2px; }
.assistant-composer .assistant-attach-btn { width:32px; height:32px; border-radius:var(--radius-sm); color:var(--content-text); padding:0; }
.assistant-composer .assistant-attach-btn svg { width:20px; height:20px; }
.assistant-composer .assistant-attach-btn:hover:not(:disabled) { background:var(--hover-bg-strong); }
.assistant-hand-btn { border-radius:999px; }
.assistant-composer-input:disabled { opacity:1; }
.assistant-run-status { display:flex; align-items:center; gap:8px; padding:8px 0; color:var(--text-secondary); }
.assistant-think-dots { display:inline-block; }
.assistant-queue { display:grid; gap:4px; border-bottom:1px solid var(--border-light); padding-bottom:8px; max-height:180px; overflow:auto; }
.assistant-queue-heading { display:flex; align-items:center; gap:6px; color:var(--text-secondary); font-size:var(--small-font-size); }
.assistant-queue-heading > span { flex:1; }
.assistant-queued-message { display:flex; gap:4px; align-items:center; min-width:0; }
.assistant-queued-text { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:var(--small-font-size); }
.assistant-queued-message form { display:flex; width:100%; gap:4px; }
.assistant-queued-message textarea { flex:1; min-width:0; color:var(--text-color); background:var(--control-bg); border:1px solid var(--control-border); border-radius:var(--control-radius); font:inherit; }
.assistant-property-row { display:flex; align-items:center; justify-content:space-between; min-height:30px; padding:2px 0; gap:12px; box-sizing:border-box; }
.assistant-property-label { flex:0 0 38%; min-width:0; overflow:hidden; color:var(--text-tertiary); font-size:inherit; line-height:22px; text-overflow:ellipsis; white-space:nowrap; }
.assistant-insights[data-tab="conversation"] .assistant-insight-identity { padding-top:4px; }
.assistant-insights[data-tab="conversation"] :is(.assistant-insight-body > .settings-description, .assistant-attachment-defaults .settings-description, .assistant-instruction-editor > .settings-description) { margin:0 0 4px; color:var(--text-tertiary); font-size:inherit; line-height:1.45; }
.assistant-insights[data-tab="conversation"] .assistant-property-heading { min-height:28px; padding:0; gap:6px; color:var(--text-secondary); font-size:var(--smaller-font-size); font-weight:600; }
.assistant-insights[data-tab="conversation"] .assistant-property-heading > svg { width:12px; height:12px; }
.assistant-insights[data-tab="conversation"] .assistant-instruction-editor { padding:0; }
.assistant-property-control { flex:1; min-width:0; display:flex; justify-content:flex-end; }
.assistant-property-control > *, .assistant-property-control .settings-row-control { min-width:0; max-width:100%; }
.assistant-property-control .settings-row-control { width:100%; }
.assistant-property-control .assistant-harness-select { width:100%; flex:1; }
.assistant-property-control :is(input,button) { font-size:var(--small-font-size); }
.assistant-properties-advanced > summary { cursor:pointer; padding:12px 0; font-size:var(--small-font-size); color:var(--text-secondary); }
.assistant-properties-advanced .assistant-property-row { display:none; }
.assistant-activity-group { border:none; border-radius:0; width:100%; min-width:0; box-sizing:border-box; }
.assistant-activity-group > summary { display:flex; align-items:center; gap:8px; cursor:pointer; color:var(--text-secondary); font-size:calc(0.875rem - 1px); padding:4px 0; min-height:28px; box-sizing:border-box; list-style:none; }
.assistant-work-stopped { margin-left:4px; padding:1px 7px; border:1px solid var(--border-color); border-radius:4px; font-size:calc(0.875rem - 2px); }
/* A stopped turn without a work row answers in the conversation, in the reply typography. */
.assistant-bubble.assistant-stopped { color:var(--text-secondary); font-family:var(--markdown-font, var(--body-font)); font-size:var(--markdown-size, var(--text-font-size)); line-height:var(--markdown-line-height, 1.55); }
.assistant-activity-group > summary::-webkit-details-marker { display:none; }
.assistant-activity-group > summary > span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.assistant-activity-group > summary:hover, .assistant-activity > summary:hover { color:var(--title-color); }
.assistant-activity-group > summary > svg { flex:0 0 auto; }
.assistant-activity-group > summary > .assistant-activity-caret { opacity:1; margin:0; }
.assistant-activity-group:hover > summary > .assistant-activity-caret, .assistant-activity-group:focus-within > summary > .assistant-activity-caret, .assistant-activity-group[open] > summary > .assistant-activity-caret { opacity:1; }
.assistant-activity-group[open] > summary > .assistant-activity-caret { transform:rotate(90deg); }
.assistant-work-duration { display:inline-flex; align-items:center; gap:7px; font-variant-numeric:tabular-nums; }
.assistant-work-duration > svg { width:14px; height:14px; flex:0 0 14px; }
.assistant-activity-group-body { margin:6px 0 8px; padding:0 8px 0 0; scrollbar-width:thin; border-radius:3px;
  background:linear-gradient(var(--surface-color-alt) 30%,transparent) center top / 100% 28px local,
    linear-gradient(transparent,var(--surface-color-alt) 70%) center bottom / 100% 28px local,
    radial-gradient(farthest-side at 50% 0,color-mix(in srgb,var(--text-secondary) 18%,transparent),transparent) center top / 100% 10px scroll,
    radial-gradient(farthest-side at 50% 100%,color-mix(in srgb,var(--text-secondary) 18%,transparent),transparent) center bottom / 100% 10px scroll;
  background-repeat:no-repeat; }
.assistant-activity-group-body:focus-visible { outline:1px solid var(--border-medium); outline-offset:3px; }
.assistant-work-timeline { list-style:none; margin:0; padding:4px 0 4px 6px; }
.assistant-work-timeline > li { position:relative; margin:0; padding:0 0 2px 19px; border-left:1px solid var(--border-medium); min-width:0; }
.assistant-work-timeline > li::before { content:''; position:absolute; top:9px; left:-3px; width:5px; height:5px; border-radius:50%; background:var(--text-secondary); box-shadow:0 0 0 3px var(--surface-color-alt); }
.assistant-work-timeline > li:last-child { padding-bottom:0; border-color:transparent; }
.assistant-work-timeline > li:last-child::after { content:''; position:absolute; top:0; left:-1px; width:1px; height:7px; background:var(--border-medium); }
.assistant-activity-commentary { color:var(--text-secondary); font-size:calc(0.875rem - 1px); padding:4px 0; }
.assistant-activity-group .assistant-activity { margin:0; padding:0; max-width:100%; width:100%; box-sizing:border-box; }
.assistant-activity > summary { display:flex; gap:8px; align-items:center; padding:2px 0; min-height:22px; color:var(--text-secondary); font-size:calc(0.875rem - 1px); }
.assistant-activity > summary > svg { flex-shrink:0; }
.assistant-activity > summary > .assistant-activity-caret { margin:0; opacity:0; }
.assistant-activity:hover > summary > .assistant-activity-caret, .assistant-activity:focus-within > summary > .assistant-activity-caret { opacity:1; }
.assistant-activity[open] > summary > .assistant-activity-caret { opacity:1; transform:rotate(90deg); }
.assistant-activity-label { display:flex; gap:4px; align-items:baseline; min-width:0; overflow:hidden; }
.assistant-activity-label > span:first-child { flex-shrink:0; }
.assistant-activity-detail { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.assistant-activity-file { display:inline; min-width:0; padding:0; border:none; background:none; color:inherit; font:inherit; text-decoration:underline dotted; text-underline-offset:3px; cursor:pointer; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.assistant-activity-file:hover { color:var(--title-color); }
.assistant-activity-body { padding:4px 0 8px 24px; }
.assistant-activity-args, .assistant-activity-output { margin:5px 0 0; padding:0; border:none; border-radius:0; background:transparent; font-family:var(--mono-font); line-height:1.5; }
.assistant-activity-meta { font-size:inherit; }
.assistant-activity-body pre, .assistant-approval-args { max-height:220px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; font-size:calc(0.875rem - 1px); }
.assistant-approval { background:var(--surface-color); border:1px solid var(--border-medium); border-radius:var(--radius); padding:12px; box-shadow:none; }
.assistant-approval-actions { gap:6px; }
.assistant-approval-actions button { font-size:var(--small-font-size); padding:5px 8px; }
.assistant-error { display:flex; gap:8px; align-items:flex-start; color:var(--negative-color); }
.assistant-error > svg { flex-shrink:0; margin-top:3px; }
.assistant-error .assistant-markdown { min-width:0; overflow-wrap:anywhere; }
.assistant-sidebar-projects { flex:0 1 auto; min-height:0; max-height:55%; overflow:auto; border-bottom:1px solid var(--border-light); }
.assistant-panel .assistant-project-toolbar { padding:0 6px; gap:4px; }
.assistant-panel .assistant-project-content { max-height:none; padding:8px; }
.assistant-panel .assistant-project-create { flex-wrap:wrap; padding:8px; }
.assistant-panel .assistant-project-create input { flex-basis:100%; }
@media (prefers-reduced-motion:reduce) { .assistant-think-dots { animation:none; } }

/* ── Pinned Sidebar Utility Strip (MCP, Usage, Budget) ─────────────────────── */
.assistant-sidebar-utilities { flex:0 0 auto; display:flex; flex-direction:column; gap:2px; padding:6px 8px 8px; border-top:1px solid var(--border-light); background:var(--sidebar-bg, var(--container-color)); }
.assistant-utility-btn { appearance:none; background:transparent; border:none; width:100%; display:flex; align-items:center; justify-content:space-between; gap:8px; padding:6px 8px; border-radius:var(--radius-sm); color:var(--text-color); font:inherit; font-size:0.78125rem; cursor:pointer; text-align:left; transition:background-color 120ms ease; }
.assistant-utility-btn:hover { background:var(--hover-bg); }
.assistant-utility-btn.active { background:var(--accent-tint-bg); color:var(--title-color); font-weight:500; }
.assistant-utility-left { display:inline-flex; align-items:center; gap:8px; min-width:0; }
.assistant-utility-left svg { width:15px; height:15px; color:var(--text-secondary); flex:none; }
.assistant-utility-btn.active .assistant-utility-left svg { color:var(--title-color); }
.assistant-utility-meta { display:inline-flex; align-items:center; gap:5px; font-family:var(--mono-font, monospace); font-size:0.6875rem; color:var(--text-secondary); flex:none; }
.assistant-utility-meta.is-warn { color:var(--tint-amber-text); }
.assistant-utility-dot { width:6px; height:6px; border-radius:999px; flex:none; }
.assistant-utility-dot.is-ok { background:var(--tint-green-text); }
.assistant-utility-dot.is-warn { background:var(--tint-amber-text); }

/* ── Streamlined Inline Allow / Disallow Approval Card ─────────────────────── */
.assistant-approval { display:flex; flex-direction:column; gap:8px; }
.assistant-approval-actions { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px 12px; }
.assistant-approval-primary { display:inline-flex; align-items:center; gap:8px; }
.assistant-approval-secondary { display:inline-flex; align-items:center; gap:6px; }
.assistant-approval-link { appearance:none; background:transparent; border:none; padding:2px 4px; font:inherit; font-size:0.75rem; color:var(--text-secondary); cursor:pointer; }
.assistant-approval-link:hover { color:var(--text-color); text-decoration:underline; }
.assistant-approval-link--danger:hover { color:var(--tint-red-text); }
.assistant-approval-sep { color:var(--text-secondary); font-size:0.75rem; }

/* ── Empty-state onboarding & composer meta pills ──────────────────────────── */
.assistant-onboard { margin-top:14px; display:flex; flex-direction:column; align-items:center; gap:10px; padding:14px 18px; border:1px solid var(--border-light); border-radius:var(--radius); background:var(--surface-color); max-width:340px; }
.assistant-onboard p { margin:0; font-size:0.8125rem; color:var(--text-secondary); text-align:center; }
.assistant-budget-banner { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:6px; padding:7px 10px; border-radius:var(--radius-sm); background:var(--tint-amber-bg); color:var(--tint-amber-text); font-size:0.78125rem; }
.assistant-meta-pill { appearance:none; background:transparent; border:none; padding:2px 6px; border-radius:var(--radius-xs); font:inherit; font-size:0.75rem; color:var(--text-secondary); cursor:pointer; }
.assistant-meta-pill:hover { background:var(--hover-bg); color:var(--text-color); }

/* ── Dedicated Assistant Workspace Views (MCP, Usage, Budget) ──────────────── */
.assistant-ws-view { display:flex; flex-direction:column; height:100%; min-height:0; }
.assistant-ws-head { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:0 calc(var(--plugin-actions-offset, 36px) + 12px) 0 calc(var(--plugin-navigation-offset, 0px) + 12px); height:var(--app-bar-height, 38px); box-sizing:border-box; border-bottom:1px solid var(--border-light); background:var(--container-color-alt); flex:0 0 auto; }
.assistant-ws-head-left { display:flex; align-items:center; gap:8px; min-width:0; overflow:hidden; }
.assistant-ws-head-sep { width:1px; height:14px; background:var(--border-light); flex:none; }
.assistant-ws-head-title { font-size:0.8125rem; font-weight:600; color:var(--title-color); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.assistant-ws-head-right { display:flex; align-items:center; gap:8px; flex:none; }
.assistant-ws-back { appearance:none; background:transparent; border:none; display:inline-flex; align-items:center; gap:4px; padding:4px 8px 4px 4px; border-radius:var(--radius-sm); font:inherit; font-size:0.78125rem; color:var(--text-secondary); cursor:pointer; }
.assistant-ws-back:hover { background:var(--hover-bg); color:var(--text-color); }
.assistant-ws-back svg { width:14px; height:14px; }
.assistant-ws-tabs { display:inline-flex; align-items:center; gap:2px; padding:2px; border-radius:var(--radius-sm); background:var(--surface-color); border:1px solid var(--border-light); }
.assistant-ws-tab { appearance:none; background:transparent; border:none; padding:3px 10px; border-radius:var(--radius-xs); font:inherit; font-size:0.75rem; color:var(--text-secondary); cursor:pointer; white-space:nowrap; }
.assistant-ws-tab:hover { color:var(--text-color); }
.assistant-ws-tab.active { background:var(--accent-tint-bg); color:var(--title-color); font-weight:500; }
.assistant-ws-body { flex:1 1 auto; min-height:0; display:flex; flex-direction:column; }
.assistant-ws-scroll { padding:18px 20px 28px; }
.assistant-ws-container { max-width:740px; margin:0 auto; display:flex; flex-direction:column; gap:14px; }
.assistant-ws-note { margin:0; padding:9px 12px; border:1px solid var(--border-light); border-radius:var(--radius-sm); background:var(--surface-color); font-size:0.78125rem; color:var(--text-secondary); line-height:1.45; }
.assistant-ws-error { padding:9px 12px; border-radius:var(--radius-sm); background:var(--tint-red-bg); color:var(--tint-red-text); font-size:0.78125rem; }
.assistant-ws-notice { padding:8px 12px; border-radius:var(--radius-sm); background:var(--tint-green-bg); color:var(--tint-green-text); font-size:0.78125rem; }
.assistant-ws-notice-inline { font-size:0.78125rem; color:var(--tint-green-text); }
.assistant-ws-muted { margin:0; font-size:0.8125rem; color:var(--text-secondary); }
.assistant-ws-list { border:1px solid var(--border-light); border-radius:var(--radius); overflow:hidden; background:var(--surface-color); }
.assistant-ws-empty { display:flex; flex-direction:column; align-items:center; gap:10px; padding:28px 16px; color:var(--text-secondary); text-align:center; }
.assistant-ws-empty p { margin:0; font-size:0.8125rem; }
.assistant-ws-row { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:8px 12px; border-bottom:1px solid var(--border-light); }
.assistant-ws-row:last-child { border-bottom:none; }
.assistant-ws-row.is-active { background:var(--accent-tint-bg); }
.assistant-ws-row-main { appearance:none; background:transparent; border:none; flex:1 1 auto; min-width:0; display:flex; align-items:center; gap:10px; text-align:left; cursor:pointer; color:inherit; font:inherit; padding:2px 0; }
.assistant-ws-dot { width:8px; height:8px; border-radius:999px; background:var(--border-medium); flex:none; }
.assistant-ws-dot.is-ok { background:var(--tint-green-text); }
.assistant-ws-dot.is-warn { background:var(--tint-amber-text); }
.assistant-ws-row-text { display:flex; flex-direction:column; gap:2px; min-width:0; }
.assistant-ws-row-title { font-size:0.8125rem; font-weight:500; color:var(--title-color); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.assistant-ws-row-sub { font-size:0.71875rem; color:var(--text-secondary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.assistant-ws-row-actions { display:inline-flex; align-items:center; gap:6px; flex:none; }
.assistant-ws-card { border:1px solid var(--border-light); border-radius:var(--radius); background:var(--surface-color); padding:14px; display:flex; flex-direction:column; gap:12px; }
.assistant-ws-card-head { display:flex; align-items:center; justify-content:space-between; gap:10px; }
.assistant-ws-card-head h3 { margin:0; font-size:0.875rem; font-weight:600; color:var(--title-color); }
.assistant-ws-form { display:flex; flex-direction:column; gap:10px; }
.assistant-ws-field { display:flex; flex-direction:column; gap:4px; font-size:0.78125rem; color:var(--text-secondary); }
.assistant-ws-field input, .assistant-ws-field select, .assistant-ws-field textarea { width:100%; box-sizing:border-box; padding:6px 9px; border:1px solid var(--border-medium); border-radius:var(--radius-sm); background:var(--background-color); color:var(--text-color); font:inherit; font-size:0.8125rem; }
.assistant-ws-field-row { display:flex; flex-wrap:wrap; gap:14px; }
.assistant-ws-check { display:inline-flex; align-items:center; gap:6px; font-size:0.8125rem; color:var(--text-color); cursor:pointer; }
.assistant-ws-seg { display:inline-flex; border:1px solid var(--border-medium); border-radius:var(--radius-sm); overflow:hidden; align-self:flex-start; }
.assistant-ws-seg button { appearance:none; background:transparent; border:none; border-left:1px solid var(--border-light); padding:4px 10px; font:inherit; font-size:0.75rem; color:var(--text-secondary); cursor:pointer; }
.assistant-ws-seg button:first-child { border-left:none; }
.assistant-ws-seg button.active { background:var(--accent-tint-bg); color:var(--title-color); font-weight:500; }
.assistant-ws-card-actions { display:flex; align-items:center; flex-wrap:wrap; gap:8px; padding-top:4px; }
.assistant-ws-spacer { flex:1 1 auto; }
.assistant-ws-tools { border-top:1px solid var(--border-light); padding-top:10px; display:flex; flex-direction:column; gap:8px; }
.assistant-ws-tools-head { display:flex; align-items:center; justify-content:space-between; gap:10px; font-size:0.78125rem; font-weight:500; }
.assistant-ws-tools-filter { width:180px; padding:4px 8px; border:1px solid var(--border-medium); border-radius:var(--radius-sm); background:var(--background-color); color:var(--text-color); font:inherit; font-size:0.75rem; }
.assistant-ws-tools-list { display:flex; flex-direction:column; gap:6px; max-height:240px; overflow:auto; }
.assistant-ws-tool-row { padding:6px 8px; border:1px solid var(--border-light); border-radius:var(--radius-sm); background:var(--background-color); }
.assistant-ws-tool-row code { font-family:var(--mono-font, monospace); font-size:0.75rem; color:var(--title-color); }
.assistant-ws-tool-row p { margin:3px 0 0; font-size:0.71875rem; color:var(--text-secondary); }
.assistant-ws-pill { margin-left:6px; padding:1px 6px; border-radius:999px; background:var(--tint-gray-bg); color:var(--tint-gray-text); font-size:0.65625rem; }
.assistant-ws-stats { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:10px; }
@media (max-width:560px) { .assistant-ws-stats { grid-template-columns:1fr; } }
.assistant-ws-stat { border:1px solid var(--border-light); border-radius:var(--radius); background:var(--surface-color); padding:12px; display:flex; flex-direction:column; gap:3px; }
.assistant-ws-stat-label { font-size:0.71875rem; color:var(--text-secondary); }
.assistant-ws-stat-val { font-size:1.125rem; font-weight:600; font-family:var(--mono-font, monospace); color:var(--title-color); }
.assistant-ws-stat-sub { font-size:0.6875rem; color:var(--text-secondary); }
.assistant-ws-bars { display:flex; align-items:flex-end; gap:6px; height:128px; padding-top:8px; }
.assistant-ws-bar-col { flex:1 1 0; min-width:0; height:100%; display:flex; flex-direction:column; align-items:center; gap:5px; }
.assistant-ws-bar-track { flex:1 1 auto; width:100%; display:flex; align-items:flex-end; justify-content:center; }
.assistant-ws-bar-fill { width:100%; max-width:28px; border-radius:3px 3px 0 0; background:var(--accent-color); opacity:0.85; }
.assistant-ws-bar-label { font-size:0.65625rem; color:var(--text-secondary); font-family:var(--mono-font, monospace); white-space:nowrap; }
.assistant-ws-table { display:flex; flex-direction:column; border-top:1px solid var(--border-light); }
.assistant-ws-table-row { appearance:none; background:transparent; border:none; border-bottom:1px solid var(--border-light); width:100%; padding:8px 4px; display:flex; align-items:center; justify-content:space-between; gap:10px; text-align:left; font:inherit; color:inherit; }
.assistant-ws-table-row:last-child { border-bottom:none; }
.assistant-ws-table-row.is-clickable { cursor:pointer; border-radius:var(--radius-xs); padding-inline:6px; }
.assistant-ws-table-row.is-clickable:hover { background:var(--hover-bg); }
.assistant-ws-table-row > div { display:flex; flex-direction:column; gap:1px; min-width:0; }
.assistant-ws-mono { font-family:var(--mono-font, monospace); font-size:0.75rem; color:var(--text-secondary); white-space:nowrap; flex:none; }
.assistant-ws-footer-bar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.assistant-ws-progress-track { height:8px; width:100%; border-radius:999px; background:var(--background-color); border:1px solid var(--border-light); overflow:hidden; }
.assistant-ws-progress-fill { height:100%; border-radius:999px; background:var(--accent-color); transition:width 180ms ease; }
.assistant-ws-progress-fill.is-exceeded { background:var(--tint-amber-text); }
.assistant-ws-warn-text { margin:0; font-size:0.78125rem; color:var(--tint-amber-text); }



`

export function injectStyles(): () => void {
  let el = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (!el) {
    el = document.createElement('style')
    el.id = STYLE_ID
    document.head.appendChild(el)
  }
  el.textContent = mathCss + CSS + chartsCss + loadingCss + projectsCss + trajectoryCss + inspectorCss
  return () => {
    if (document.getElementById(STYLE_ID) === el) el.remove()
  }
}
