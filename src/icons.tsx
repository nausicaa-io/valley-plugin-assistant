import { React } from './runtime'
import type { FC, ReactNode } from 'react'

/**
 * Inline SVG icons (no bundled icon library).
 * Each icon is a component so its JSX (→ `React.createElement`) runs at render
 * time — never at module-evaluation time, when the host's `React` binding is
 * not yet assigned (`initRuntime` runs inside `register()`, after import). A
 * top-level `svg(<…/>)` would throw on load and fail the whole plugin.
 */
type IconProps = { className?: string }

const Svg: FC<IconProps & { children: ReactNode }> = ({ className, children }) => (
  <svg
    className={className}
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
)

export const Plus: FC<IconProps> = (p) => (
  <Svg {...p}>
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </Svg>
)

export const Trash: FC<IconProps> = (p) => (
  <Svg {...p}>
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
  </Svg>
)

export const Stop: FC<IconProps> = (p) => (
  <Svg {...p}>
    <rect x="6" y="6" width="12" height="12" rx="1" />
  </Svg>
)

export const ShieldAlert: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11Z" />
    <path d="M12 8v5m0 3h.01" />
  </Svg>
)

export const ShieldCheck: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11Z" />
    <path d="m8 12 3 3 5-6" />
  </Svg>
)

export const Check: FC<IconProps> = (p) => (
  <Svg {...p}>
    <polyline points="20 6 9 17 4 12" />
  </Svg>
)

export const X: FC<IconProps> = (p) => (
  <Svg {...p}>
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </Svg>
)

export const Copy: FC<IconProps> = (p) => (
  <Svg {...p}>
    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </Svg>
)

export const ChevronRight: FC<IconProps> = (p) => (
  <Svg {...p}>
    <polyline points="9 18 15 12 9 6" />
  </Svg>
)

export const ChevronUp: FC<IconProps> = (p) => <Svg {...p}><polyline points="6 15 12 9 18 15" /></Svg>
export const ChevronDown: FC<IconProps> = (p) => <Svg {...p}><polyline points="6 9 12 15 18 9" /></Svg>

export const ChevronLeft: FC<IconProps> = (p) => (
  <Svg {...p}>
    <polyline points="15 18 9 12 15 6" />
  </Svg>
)

/* react-icons FaRegFolder / FaRegFolderOpen / SlNote paths (plugins can't bundle react-icons — it would
   drag in a second React instance), inlined; their viewBoxes carry the margin stroke icons have, so they weigh the same at one box size. */
export const Folder: FC<IconProps> = ({ className }) => (
  <svg className={className} width="16" height="16" viewBox="-32 -32 576 576" fill="currentColor" aria-hidden="true">
    <path d="M464 128H272l-54.63-54.63c-6-6-14.14-9.37-22.63-9.37H48C21.49 64 0 85.49 0 112v288c0 26.51 21.49 48 48 48h416c26.51 0 48-21.49 48-48V176c0-26.51-21.49-48-48-48zm0 272H48V112h140.12l54.63 54.63c6 6 14.14 9.37 22.63 9.37H464v224z" />
  </svg>
)

export const FolderOpen: FC<IconProps> = ({ className }) => (
  <svg className={className} width="16" height="16" viewBox="-36 -32 648 576" fill="currentColor" aria-hidden="true">
    <path d="M527.9 224H480v-48c0-26.5-21.5-48-48-48H272l-64-64H48C21.5 64 0 85.5 0 112v288c0 26.5 21.5 48 48 48h400c16.5 0 31.9-8.5 40.7-22.6l79.9-128c20-31.9-3-73.4-40.7-73.4zM48 118c0-3.3 2.7-6 6-6h134.1l64 64H426c3.3 0 6 2.7 6 6v42H152c-16.8 0-32.4 8.8-41.1 23.2L48 351.4zm400 282H72l77.2-128H528z" />
  </svg>
)

export const FolderPlus: FC<IconProps> = (p) => (
  <Svg {...p}><path d="M12 10v6m-3-3h6" /><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9L9.6 3.9A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></Svg>
)

/** New chat (SlNote), everywhere a chat is started. */
export const Compose: FC<IconProps> = ({ className }) => (
  <svg className={className} width="16" height="16" viewBox="-128 -128 1280 1280" fill="currentColor" aria-hidden="true">
    <path d="M799.344 960.288h-736v-800h449.6l64.704-62.336-1.664-1.664H63.344c-35.344 0-64 28.656-64 64v800c0 35.344 28.656 64 64 64h736c35.344 0 64-28.656 64-64V491.632l-64 61.088v407.568zM974.224 41.44C945.344 13.76 913.473-.273 879.473-.273c-53.216 0-92.032 34.368-102.592 44.897-14.976 14.784-439.168 438.353-439.168 438.353-3.328 3.391-5.76 7.535-7.008 12.143-11.488 42.448-69.072 230.992-69.648 232.864-2.976 9.664-.32 20.193 6.8 27.217a26.641 26.641 0 0 0 18.913 7.84c2.752 0 5.52-.4 8.239-1.248 1.952-.656 196.496-63.569 228.512-73.12 4.224-1.248 8.048-3.536 11.216-6.624 20.208-19.936 410.112-403.792 441.664-436.384 32.624-33.664 48.847-68.657 48.223-104.097-.591-35.008-17.616-68.704-50.4-100.128zm-43.791 159.679c-17.808 18.368-157.249 156.16-414.449 409.536l-19.68 19.408c-29.488 9.12-100.097 31.808-153.473 49.024 17.184-56.752 37.808-125.312 47.008-157.743C444.8 466.464 808.223 103.6 822.03 89.968c2.689-2.689 27.217-26.257 57.44-26.257 17.153 0 33.681 7.824 50.465 23.92 20.065 19.248 30.4 37.744 30.689 55.024.32 17.792-9.84 37.456-30.191 58.464z" />
  </svg>
)

/* react-icons MdOutlineFrontHand path (filled, 24 viewBox) — the open-palm "stop"
   glyph for the assistant-permission control. Inlined for the same reason. */
export const Hand: FC<IconProps> = ({ className }) => (
  <svg className={className} width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M18.5 8c-.17 0-.34.02-.5.05V4.5a2.5 2.5 0 0 0-3.04-2.44A2.502 2.502 0 0 0 12.5 0c-1.06 0-1.96.66-2.33 1.59A2.5 2.5 0 0 0 7 4v.55A2.5 2.5 0 0 0 4 7v8.5c0 4.69 3.81 8.5 8.5 8.5s8.5-3.81 8.5-8.5v-5A2.5 2.5 0 0 0 18.5 8zm.5 7.5a6.5 6.5 0 1 1-13 0V7c0-.28.22-.5.5-.5s.5.22.5.5v5h2V4c0-.28.22-.5.5-.5s.5.22.5.5v7h2V2.5c0-.28.22-.5.5-.5s.5.22.5.5V11h2V4.5c0-.28.22-.5.5-.5s.5.22.5.5v8.92c-1.77.77-3 2.53-3 4.58h2c0-1.66 1.34-3 3-3v-4.5c0-.28.22-.5.5-.5s.5.22.5.5v5z" />
  </svg>
)

/* lucide TriangleAlert — the danger glyph for the "Dangerously skip permissions"
   permission item (stroke-based to sit cleanly beside the hand/chevrons). */
export const Warning: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
    <path d="M12 9v4" />
    <path d="M12 17h.01" />
  </Svg>
)

/* react-icons CiCircleCheck (Circum Icons), inlined verbatim — importing react-icons
   would bundle a second React into the plugin and break the api.React invariant. */
export const CircleCheck: FC<IconProps> = ({ className }) => (
  <svg className={className} width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M15.81,10.4a.5.5,0,0,0-.71-.71l-3.56,3.56L9.81,11.52a.5.5,0,0,0-.71.71l2.08,2.08a.513.513,0,0,0,.71,0Z" />
    <path d="M12,21.934A9.934,9.934,0,1,1,21.933,12,9.945,9.945,0,0,1,12,21.934ZM12,3.067A8.934,8.934,0,1,0,20.933,12,8.944,8.944,0,0,0,12,3.067Z" />
  </svg>
)

export const Tool: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
  </Svg>
)

/* react-icons TiPinOutline / TiPin (Typicons, 24 viewBox), inlined: a chat's pin button, outline while unpinned and filled while pinned. */
export const PinOutline: FC<IconProps> = ({ className }) => (
  <svg className={className} width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M21.436 7.586l-3.998-4.02c-.752-.756-2.063-.764-2.83-.006-.196.196-.35.436-.418.629-.653 1.362-1.354 2.215-2.254 2.727l-.217.105c-.968.485-2.285.979-4.719.979-.266 0-.521.052-.766.152-.484.202-.879.595-1.082 1.084-.199.484-.199 1.041 0 1.525.104.249.25.471.435.651l3.235 3.235-3.822 5.353 5.352-3.822 3.227 3.227c.186.189.406.339.656.441.247.103.503.154.766.154s.519-.052.765-.154c.498-.205.883-.592 1.08-1.078.103-.242.155-.507.155-.768 0-2.436.494-3.752.978-4.721.496-.992 1.369-1.748 2.754-2.414.271-.104.51-.256.711-.457.772-.782.768-2.051-.008-2.822zm-5.248 4.801c-.819 1.643-1.188 3.37-1.195 5.604l-7.993-7.991c2.139 0 3.814-.335 5.396-1.084l.235-.105c1.399-.699 2.468-1.893 3.388-3.834l3.924 4.051c-1.863.893-3.056 1.96-3.755 3.359z" />
  </svg>
)
export const PinFilled: FC<IconProps> = ({ className }) => (
  <svg className={className} width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M16.729 4.271c-.389-.391-1.021-.393-1.414-.004-.104.104-.176.227-.225.355-.832 1.736-1.748 2.715-2.904 3.293-1.297.64-2.786 1.085-5.186 1.085-.13 0-.26.025-.382.076-.245.102-.439.297-.541.541-.101.244-.101.52 0 .764.051.123.124.234.217.326l3.243 3.243-4.537 6.05 6.05-4.537 3.242 3.242c.092.094.203.166.326.217.122.051.252.078.382.078s.26-.027.382-.078c.245-.102.44-.295.541-.541.051-.121.077-.252.077-.381 0-2.4.444-3.889 1.083-5.166.577-1.156 1.556-2.072 3.293-2.904.129-.049.251-.121.354-.225.389-.393.387-1.025-.004-1.414l-3.997-4.02z" />
  </svg>
)

export const Pencil: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
    <path d="m15 5 4 4" />
  </Svg>
)

export const Chat: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
  </Svg>
)

/** Telegram's paper-plane mark — flags conversations mirrored from Telegram. */
export const Telegram: FC<IconProps> = (p) => (
  <Svg {...p}>
    <path d="M21.5 4.3 2.9 11.5c-.9.35-.9 1.55.05 1.85l4.55 1.4 1.75 5.4c.25.75 1.2.95 1.7.3l2.5-3.2 4.7 3.45c.6.45 1.45.1 1.6-.6l3.05-14.5c.2-.95-.7-1.75-1.6-1.4z" />
    <path d="m8 13.5 9.5-6-7 7.3" />
  </Svg>
)

/** WhatsApp mark — Font Awesome FaWhatsapp path (filled, 448×512 viewBox). */
export const WhatsApp: FC<IconProps> = ({ className }) => (
  <svg className={className} width="16" height="16" viewBox="0 0 448 512" fill="currentColor" aria-hidden="true">
    <path d="M380.9 97.1C339 55.1 283.2 32 223.9 32c-122.4 0-222 99.6-222 222 0 39.1 10.2 77.3 29.6 111L0 480l117.7-30.9c32.4 17.7 68.9 27 106.1 27h.1c122.3 0 224.1-99.6 224.1-222 0-59.3-25.2-115-67.1-157zm-157 341.6c-33.2 0-65.7-8.9-94-25.7l-6.7-4-69.8 18.3L72 359.2l-4.4-7c-18.5-29.4-28.2-63.3-28.2-98.2 0-101.7 82.8-184.5 184.6-184.5 49.3 0 95.6 19.2 130.4 54.1 34.8 34.9 56.2 81.2 56.1 130.5 0 101.8-84.9 184.6-186.6 184.6zm101.2-138.2c-5.5-2.8-32.8-16.2-37.9-18-5.1-1.9-8.8-2.8-12.5 2.8-3.7 5.6-14.3 18-17.6 21.8-3.2 3.7-6.5 4.2-12 1.4-32.6-16.3-54-29.1-75.5-66-5.7-9.8 5.7-9.1 16.3-30.3 1.8-3.7.9-6.9-.5-9.7-1.4-2.8-12.5-30.1-17.1-41.2-4.5-10.8-9.1-9.3-12.5-9.5-3.2-.2-6.9-.2-10.6-.2-3.7 0-9.7 1.4-14.8 6.9-5.1 5.6-19.4 19-19.4 46.3 0 27.3 19.9 53.7 22.6 57.4 2.8 3.7 39.1 59.7 94.8 83.8 35.2 15.2 49 16.5 66.6 13.9 10.7-1.6 32.8-13.4 37.4-26.4 4.6-13 4.6-24.1 3.2-26.4-1.3-2.5-5-3.9-10.5-6.6z" />
  </svg>
)

export const Trajectory: FC<IconProps> = (p) => <Svg {...p}><path d="M3 3v16a2 2 0 0 0 2 2h16M10 6h8M8 11h7M12 16h6" /></Svg>
export const Steer: FC<IconProps> = (p) => <Svg {...p}><path d="M5 20v-7a5 5 0 0 1 5-5h9m-5-5 5 5-5 5" /></Svg>
export const Queue: FC<IconProps> = (p) => <Svg {...p}><path d="M4 6h16M4 12h10M4 18h10m4-3 3 3-3 3" /></Svg>
export const Chevrons: FC<IconProps> = (p) => <Svg {...p}><path d="m5 6 6 6-6 6m8-12 6 6-6 6" /></Svg>

export const ReadBook: FC<IconProps> = (p) => <Svg {...p}><path d="M12 7v14m0-14C9 4 5 3 2 3v16c4 0 7 1 10 2m0-14c3-3 7-4 10-4v16c-4 0-7 1-10 2" /></Svg>
export const FileText: FC<IconProps> = (p) => <Svg {...p}><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5M9 13h6M9 17h4" /></Svg>
export const Terminal: FC<IconProps> = (p) => <Svg {...p}><rect x="3" y="3" width="18" height="18" rx="3" /><path d="m7 8 3 3-3 3m6 1h4" /></Svg>

export const ArrowDown: FC<IconProps> = (p) => <Svg {...p}><path d="M12 4v16m7-7-7 7-7-7" /></Svg>

export const Clock: FC<IconProps> = (p) => <Svg {...p}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></Svg>
export const Search: FC<IconProps> = (p) => <Svg {...p}><circle cx="10.5" cy="10.5" r="7.5" /><path d="m16 16 5 5" /></Svg>
export const More: FC<IconProps> = (p) => <Svg {...p}><g fill="currentColor" stroke="none"><circle cx="4" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="20" cy="12" r="1.5" /></g></Svg>

const speedometerPaths = ["M128 416h256v48H128zM256 288c17.7 0 32-14.3 32-32s-14.3-32-32-32c-3 0-6 .4-8.8 1.2l-66.7-48.7-4 3.5 48.9 66.7c-.9 2.9-1.4 6-1.4 9.3 0 17.7 14.3 32 32 32z", "M256 48C141.1 48 48 141.1 48 256c0 48.3 16.5 92.7 44.1 128h58.8l4-4 22.1-22.1-22.9-22.9-22.1 22c-19.9-24.3-32.1-54-35.2-85H128v-32H96.8c3.1-31 15.3-60.7 35.2-85l22.1 22 22.9-22.9-22-22.1c24.3-19.9 54-32.1 85-35.2V128h32V96.8c31 3.1 60.7 15.3 85 35.2l-22 22.1 22.9 22.9 22.1-22c19.9 24.3 32.1 54 35.2 85H384v32h31.2c-3.1 31-15.3 60.7-35.2 85l-22.1-22-22.9 22.9 22.1 22.1 4 4h58.8c27.6-35.3 44.1-79.7 44.1-128 0-114.9-93.1-208-208-208z"]
export const speedometerIcon = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">${speedometerPaths.map(d => `<path d="${d}"/>`).join('')}</svg>`)}`
export const Speedometer: FC<IconProps> = ({ className }) => <svg className={className} width="16" height="16" viewBox="0 0 512 512" fill="currentColor" aria-hidden="true">{speedometerPaths.map(d => <path key={d} d={d} />)}</svg>

export const Microphone: FC<IconProps> = p => <Svg {...p}><rect x="9" y="2" width="6" height="12" rx="3" /><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3" /></Svg>
export const ReturnKey: FC<IconProps> = p => <Svg {...p}><path d="M20 4v7a4 4 0 0 1-4 4H4m5-5-5 5 5 5" /></Svg>

export const Stopwatch: FC<IconProps> = (p) => <Svg {...p}><path d="M10 2h4M12 2v3m6 1 2-2M12 9v4" /><circle cx="12" cy="13" r="8" /></Svg>
export const User: FC<IconProps> = (p) => <Svg {...p}><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></Svg>
export const Sparkle: FC<IconProps> = (p) => <Svg {...p}><path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9z" /><path d="M19 16v4m-2-2h4" /></Svg>
export const Info: FC<IconProps> = (p) => <Svg {...p}><circle cx="12" cy="12" r="9" /><path d="M12 11v5" /><circle cx="12" cy="7.5" r=".6" fill="currentColor" /></Svg>
export const Database: FC<IconProps> = (p) => <Svg {...p}><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" /></Svg>
export const Gauge: FC<IconProps> = (p) => <Svg {...p}><path d="m12 14 4-4M3.3 19a10 10 0 1 1 17.4 0" /></Svg>
export const Lightbulb: FC<IconProps> = (p) => <Svg {...p}><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.6.5 1.1 1.3 1.1 2.2h5c0-.9.5-1.7 1.1-2.2A6 6 0 0 0 12 3z" /></Svg>
export const Command: FC<IconProps> = (p) => <Svg {...p}><path d="M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3z" /></Svg>
export const Paperclip: FC<IconProps> = (p) => <Svg {...p}><path d="m21 11-8.6 8.6a5 5 0 0 1-7-7l8.5-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.3-2.3l7.9-8" /></Svg>
export const QuestionCircle: FC<IconProps> = (p) => <Svg {...p}><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6" /><path d="M12 17.5h.01" /></Svg>
export const ClipboardList: FC<IconProps> = (p) => <Svg {...p}><rect x="5" y="4" width="14" height="17" rx="2" /><path d="M9 4V3h6v1M9 10h6M9 14h6M9 18h3" /></Svg>
export const Send: FC<IconProps> = (p) => <Svg {...p}><path d="M21 3 10 14M21 3l-7 18-4-7-7-4z" /></Svg>
export const Shrink: FC<IconProps> = (p) => <Svg {...p}><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" /></Svg>
export const Retry: FC<IconProps> = (p) => <Svg {...p}><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" /></Svg>
export const Plug: FC<IconProps> = (p) => <Svg {...p}><path d="M12 22v-5M9 8V2M15 8V2" /><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" /></Svg>
export const BarChart: FC<IconProps> = (p) => <Svg {...p}><path d="M3 3v18h18M18 17V9M13 17V5M8 17v-3" /></Svg>
export const Coins: FC<IconProps> = (p) => <Svg {...p}><circle cx="8" cy="8" r="6" /><path d="M18.09 10.37A6 6 0 1 1 10.34 18M7 6h1v4M16.71 13.88l.7.71-2.82 2.82" /></Svg>
