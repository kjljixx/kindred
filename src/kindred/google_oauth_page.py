from __future__ import annotations

from html import escape

OAUTH_START_PATH = "/api/google-docs/oauth/start"
OAUTH_CHANNEL = "kindred-google-docs"
SUCCESS_COUNTDOWN_S = 3

FAILURES: dict[str, tuple[str, str]] = {
  "cancelled": ("Sign-in cancelled", ""),
  "expired": (
    "Sign-in link expired",
    "This sign-in took too long or started in another browser.",
  ),
  "norefresh": (
    "Google sent no refresh token",
    "Remove kindred at myaccount.google.com/permissions, then try again.",
  ),
}

FONT_LINK = (
  '<link rel="preconnect" href="https://fonts.googleapis.com">'
  '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>'
  '<link href="https://fonts.googleapis.com/css2?family=Geist:wght@100..900&display=swap" rel="stylesheet">'
)

STYLE = """
:root {
  --bg: hsl(240, 5%, 16%);
  --text: hsl(240, 6%, 90%);
  --text-bright: hsl(0, 0%, 98%);
  --text-muted: hsl(240, 5%, 65%);
  --text-subtle: hsl(240, 4%, 46%);
  --danger: hsl(0, 93%, 82%);
  --accent: hsl(218, 83%, 53%);
  --accent-hover: hsl(215, 91%, 57%);
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font-family: Geist, ui-sans-serif, system-ui, sans-serif; font-size: 16px; line-height: 1.5; }
main { min-height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 24px; text-align: center; }
h1 { margin: 0; color: var(--text-bright); font-size: 22px; font-weight: 600; line-height: 1.25; }
h1.failure { color: var(--danger); }
p { margin: 0; color: var(--text); }
p.note { color: var(--text-subtle); font-size: 14px; }
.actions { display: flex; align-items: center; gap: 8px; margin-top: 12px; }
.btn { display: inline-flex; align-items: center; justify-content: center; border: none; border-radius: 2px; padding: 6px 12px; font: inherit; font-size: 18px; font-weight: 600; text-decoration: none; cursor: pointer; background: transparent; color: inherit; }
.btn-primary { background: var(--accent); color: hsl(0, 0%, 100%); }
.btn-primary:hover { background: var(--accent-hover); }
.btn-tertiary { padding: 2px 4px; color: var(--text-muted); font-size: 16px; font-weight: 700; }
.btn-tertiary:hover { color: var(--text); }
"""

SUCCESS_SCRIPT = """
new BroadcastChannel("%(channel)s").postMessage({ type: "connected" });
var remaining = %(seconds)d;
var note = document.getElementById("note");
function tick() {
  if (remaining <= 0) {
    note.textContent = "Closing\\u2026";
    window.close();
    return;
  }
  note.textContent = "This window closes in " + remaining + " s.";
  remaining -= 1;
  setTimeout(tick, 1000);
}
tick();
"""

CLOSE_SCRIPT = """
document.getElementById("close").addEventListener("click", function () { window.close(); });
"""


def render_oauth_result_page(kind: str, email: str | None = None) -> str:
  if kind == "success":
    title = "Google Docs connected"
    body = (
      f"<h1>{title}</h1>"
      + (f"<p>{escape(email)}</p>" if email else "")
      + f'<p class="note" id="note">This window closes in {SUCCESS_COUNTDOWN_S} s.</p>'
      + '<div class="actions"><button type="button" class="btn btn-primary" id="close">Close window</button></div>'
    )
    script = SUCCESS_SCRIPT % {"channel": OAUTH_CHANNEL, "seconds": SUCCESS_COUNTDOWN_S} + CLOSE_SCRIPT
  else:
    title, text = FAILURES[kind]
    body = (
      f'<h1 class="failure">{escape(title)}</h1>'
      + (f"<p>{escape(text)}</p>" if text else "")
      + '<div class="actions">'
      + f'<a class="btn btn-primary" href="{OAUTH_START_PATH}">Try again</a>'
      + '<button type="button" class="btn btn-tertiary" id="close">Close window</button>'
      + "</div>"
    )
    script = CLOSE_SCRIPT
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    '<meta name="viewport" content="width=device-width, initial-scale=1">'
    f"<title>{escape(title)}</title>{FONT_LINK}<style>{STYLE}</style></head>"
    f"<body><main>{body}</main><script>{script}</script></body></html>"
  )
