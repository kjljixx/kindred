from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
import re
import time
from urllib.parse import urlencode
from collections import deque
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, StreamingResponse
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles
import httpx
from pydantic import BaseModel, Field

from kindred.chat import CODEX_MODEL, CODEX_MODEL_PREFIX, DEFAULT_MODEL, chat_draft_stream
from kindred.google_oauth_page import render_oauth_result_page
from kindred.google_sessions import GoogleSessionStore, SESSION_MAX_AGE_S
from kindred.tracing import configure_tracing

load_dotenv()

STATIC_DIR = Path(__file__).resolve().parent / "static" / "dist"

app = FastAPI(title="kindred", docs_url=None, redoc_url=None)
logger = logging.getLogger(__name__)

_http_client: httpx.AsyncClient | None = None
_google_session_store: GoogleSessionStore | None = None
_google_access_tokens: dict[str, tuple[str, float]] = {}
_google_access_token_locks: dict[str, asyncio.Lock] = {}
GOOGLE_ACCESS_TOKEN_EXPIRY_SKEW_S = 60.0
GOOGLE_SESSION_COOKIE = "kindred_google_session"
GOOGLE_OAUTH_REDIRECT_URI = os.environ.get(
  "GOOGLE_OAUTH_REDIRECT_URI",
  "https://kindred.kjljixx.com/api/google-docs/oauth/callback",
)
REQUIRE_OPENROUTER_FREE_MODEL = os.environ.get(
  "KINDRED_REQUIRE_OPENROUTER_FREE_MODEL", ""
).lower() in ("1", "true", "yes", "on")
CODEX_ALLOWED_EMAILS = frozenset(
  email.strip().lower()
  for email in os.environ.get("KINDRED_CODEX_ALLOWED_EMAILS", "").split(",")
  if email.strip()
)
CODEX_LOGIN_COMMAND = (
  'python -c "from litellm.llms.chatgpt.authenticator import Authenticator; '
  'Authenticator().get_access_token()"'
)
print(f"[CODEX CONFIG] model={CODEX_MODEL} allowed_emails={len(CODEX_ALLOWED_EMAILS)}")


def get_google_session_store() -> GoogleSessionStore:
  global _google_session_store
  if _google_session_store is None:
    _google_session_store = GoogleSessionStore()
  return _google_session_store


def verified_email_from_id_token(id_token: str | None) -> str | None:
  """Read the email claim. The token comes straight from Google's token endpoint over TLS, so the signature is not checked."""
  if not id_token:
    return None
  payload = id_token.split(".")[1]
  claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
  if not claims.get("email_verified"):
    return None
  return str(claims["email"]).strip().lower()


def resolve_chat_model(request: Request, requested: str) -> str:
  session_id = request.cookies.get(GOOGLE_SESSION_COOKIE)
  email = get_google_session_store().get_email(session_id) if session_id else None
  allowed = email in CODEX_ALLOWED_EMAILS
  if requested.startswith(CODEX_MODEL_PREFIX) and not allowed:
    raise HTTPException(status_code=403, detail=f"{requested} is not available for this account")
  model = CODEX_MODEL if allowed and requested == DEFAULT_MODEL else requested
  email_hash = hashlib.sha256(email.encode("utf-8")).hexdigest()[:8] if email else "none"
  print(f"[CODEX ROUTE] requested={requested} resolved={model} allowed={allowed} email_hash={email_hash}")
  return model


def require_codex_login(model: str) -> None:
  if not model.startswith(CODEX_MODEL_PREFIX):
    return
  from litellm.llms.chatgpt.authenticator import Authenticator

  if not os.path.exists(Authenticator().auth_file):
    raise HTTPException(
      status_code=503,
      detail=f"ChatGPT login missing on the server. Run once: {CODEX_LOGIN_COMMAND}",
    )


def require_google_session(request: Request) -> str:
  session_id = request.cookies.get(GOOGLE_SESSION_COOKIE)
  if not session_id or not get_google_session_store().session_exists(session_id):
    raise HTTPException(status_code=401, detail="Google Docs authorization required (401)")
  return session_id


def clear_access_token(session_id: str) -> None:
  _google_access_tokens.pop(session_id, None)


async def get_access_token(session_id: str) -> str:
  now = time.monotonic()
  cached = _google_access_tokens.get(session_id)
  if cached and now < cached[1] - GOOGLE_ACCESS_TOKEN_EXPIRY_SKEW_S:
    return cached[0]

  lock = _google_access_token_locks.setdefault(session_id, asyncio.Lock())
  async with lock:
    now = time.monotonic()
    cached = _google_access_tokens.get(session_id)
    if cached and now < cached[1] - GOOGLE_ACCESS_TOKEN_EXPIRY_SKEW_S:
      return cached[0]

    refresh_token = get_google_session_store().get_refresh_token(session_id)
    if not refresh_token:
      clear_access_token(session_id)
      raise HTTPException(status_code=401, detail="Google Docs authorization required (401)")
    response = await get_http_client().post(
      "https://oauth2.googleapis.com/token",
      data={
        "client_id": os.environ["GOOGLE_OAUTH_CLIENT_ID"],
        "client_secret": os.environ["GOOGLE_OAUTH_CLIENT_SECRET"],
        "refresh_token": refresh_token,
        "grant_type": "refresh_token",
      },
    )
    if response.is_error:
      clear_access_token(session_id)
      raise HTTPException(
        status_code=401,
        detail="Google Docs authorization could not be refreshed (401)",
      )
    token_response = response.json()
    access_token = token_response["access_token"]
    expires_in = float(token_response.get("expires_in", 0))
    _google_access_tokens[session_id] = (access_token, time.monotonic() + expires_in)
    return access_token


def get_http_client() -> httpx.AsyncClient:
  global _http_client
  if _http_client is None or _http_client.is_closed:
    _http_client = httpx.AsyncClient(timeout=15.0)
  return _http_client


WRITE_RATE_WINDOW_S = 60.0
READ_RATE_WINDOW_S = 60.0
READ_LIMIT_PER_USER_PER_MINUTE = 300
REVISION_TAB_EXPIRY_S = 3600.0

_write_times: deque[float] = deque()
_write_slot_lock = asyncio.Lock()
_read_times: dict[str, deque[float]] = {}
_revision_tabs: dict[tuple[str, str, str], tuple[float, float]] = {}
_read_slot_lock = asyncio.Lock()


def earliest_write_time(
  times: Iterable[float], now: float, window_s: float = WRITE_RATE_WINDOW_S
) -> float:
  earliest = now
  covered = 1
  for r in sorted((t for t in times if t > now - window_s and t <= now), reverse=True):
    candidate = r + covered * covered / window_s
    if candidate > earliest:
      earliest = candidate
    covered += 1
  return earliest


async def acquire_write_slot() -> float:
  """Wait until the square-root write budget allows another send; returns seconds waited."""
  async with _write_slot_lock:
    arrived = time.perf_counter()
    send_at = earliest_write_time(_write_times, arrived)
    if send_at > arrived:
      await asyncio.sleep(send_at - arrived)
    sent_at = time.perf_counter()
    _write_times.append(sent_at)
    cutoff = sent_at - WRITE_RATE_WINDOW_S
    while _write_times[0] <= cutoff:
      _write_times.popleft()
    return sent_at - arrived


def earliest_read_time(times: Iterable[float], now: float) -> float:
  earliest = now
  for covered, sent_at in enumerate(
    sorted((t for t in times if now - READ_RATE_WINDOW_S < t <= now), reverse=True),
    start=1,
  ):
    earliest = max(
      earliest,
      sent_at + covered * covered * READ_RATE_WINDOW_S
      / (READ_LIMIT_PER_USER_PER_MINUTE * READ_LIMIT_PER_USER_PER_MINUTE),
    )
  return earliest


def revision_extra_delay(background: bool, idle_seconds: float) -> float:
  idle_delay = 5.0 if idle_seconds >= 300 else 3.0 if idle_seconds >= 120 else 1.0 if idle_seconds >= 30 else 0.0
  return max(5.0 if background else 0.0, idle_delay)


async def reserve_revision_read(
  session_id: str, document_id: str, tab_id: str, background: bool, idle_seconds: float
) -> bool:
  now = time.perf_counter()
  key = (session_id, document_id, tab_id)
  extra_delay = revision_extra_delay(background, idle_seconds)
  async with _read_slot_lock:
    for stale_key, (_, seen_at) in list(_revision_tabs.items()):
      if seen_at < now - REVISION_TAB_EXPIRY_S:
        del _revision_tabs[stale_key]
    previous = _revision_tabs.get(key)
    if previous:
      base_due, _ = previous
      next_due = base_due + extra_delay
      if now < next_due:
        _revision_tabs[key] = (base_due, now)
        return False
    times = _read_times.setdefault(session_id, deque())
    while times and times[0] <= now - READ_RATE_WINDOW_S:
      times.popleft()
    if earliest_read_time(times, now) > now:
      if previous:
        _revision_tabs[key] = (previous[0], now)
      return False
    times.append(now)
    _revision_tabs[key] = (earliest_read_time(times, now), now)
    logger.debug("google revision read reserved: background=%s idle_seconds=%.0f recent_reads=%d",
                 background, idle_seconds, len(times))
    return True


class SelectionOffsets(BaseModel):
  from_: int = Field(default=0, alias="from")
  to: int = 0

  model_config = {"populate_by_name": True}


class ChatMessage(BaseModel):
  role: str
  content: str
  draft_text: str = ""
  selection: SelectionOffsets | None = None


class ChatRequest(BaseModel):
  model: str = DEFAULT_MODEL
  messages: list[ChatMessage] = Field(default_factory=list)
  message: str
  draft_text: str = ""
  selection: SelectionOffsets | None = None
  conflict_context: str = ""


class MathDetectionRequest(BaseModel):
  text: str = Field(max_length=10_000)
  candidates: list[dict[str, Any]] | None = None


class FolderOption(BaseModel):
  id: str
  path: str


class FolderDraft(BaseModel):
  title: str = ""
  text: str = ""


class FolderSuggestRequest(BaseModel):
  draft: FolderDraft
  folders: list[FolderOption]


class GoogleDocsBatchUpdateRequest(BaseModel):
  document_id: str = Field(alias="documentId")
  requests: list[dict[str, Any]] = Field(default_factory=list)
  target_revision_id: str | None = Field(default=None, alias="targetRevisionId")

  model_config = {"populate_by_name": True}


class GoogleDocsCreateRequest(BaseModel):
  title: str = Field(default="Untitled", max_length=250)


GOOGLE_DOCS_DOCUMENT_ID = "1sADU8OrbDmZW1VyuaARqjVNjmWLHl2wWl3R71WkCEDI"


def math_detection_candidates(text: str) -> list[dict[str, Any]]:
  candidates = []
  for match in re.finditer(r"[^\s.;:!?]+", text):
    value = match.group()
    start = match.start()
    while value and value[0] in ",)]}\"":
      value = value[1:]
      start += 1
    while value and value[-1] in ",([{":
      value = value[:-1]
    if value:
      candidates.append({"start": start, "end": start + len(value), "text": value})
  return candidates


async def detect_math_with_jev(
  text: str,
  supplied_candidates: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
  api_key = os.environ.get("OPENROUTER_API_KEY")
  if not api_key:
    raise HTTPException(status_code=503, detail="OPENROUTER_API_KEY is not configured")

  candidates = supplied_candidates or math_detection_candidates(text)
  candidates = [
    candidate
    for candidate in candidates
    if (
      isinstance(candidate.get("start"), int)
      and isinstance(candidate.get("end"), int)
      and 0 <= candidate["start"] < candidate["end"] <= len(text)
    )
  ]
  for candidate in candidates:
    candidate["text"] = text[candidate["start"]:candidate["end"]]
  if not candidates:
    return []

  questions = {
    f"candidate_{index}": {
      "type": "noul",
      "instructions": (
        f"Does candidate {index}, {candidate['text']!r} at source offsets "
        f"{candidate['start']}:{candidate['end']}, function as mathematical "
        "notation in the source sentence? A letter naming a variable, unknown, "
        "root, set, point, or other mathematical object is mathematical notation "
        "even when it appears alone in a sentence, such as 'let x be real', "
        "'solve for y', or 'the root is x'. A letter in a name, course title, "
        "grade, acronym, or ordinary prose is not mathematical notation. "
        "Likewise, ordinary quantities, numeric ranges, URLs, email addresses, "
        "and phone numbers are not mathematical notation. Judge only the "
        "identified candidate using the complete source context."
      ),
      "true": (
        "The candidate denotes a mathematical object or expression that should "
        "be rendered as math"
      ),
      "false": (
        "The candidate is ordinary prose, a name, label, title, grade, quantity, "
        "URL, email address, or phone number"
      ),
    }
    for index, candidate in enumerate(candidates)
  }
  response = await get_http_client().post(
    "https://openrouter.ai/api/alpha/decisions",
    headers={"Authorization": f"Bearer {api_key}"},
    json={
      "model": "~typesafe/jev-latest",
      "state": {"source": text, "candidates": candidates},
      "questions": questions,
    },
  )
  if response.is_error:
    logger.warning(
      "Jev math detection failed status=%s candidates=%s",
      response.status_code,
      len(candidates),
    )
    raise HTTPException(status_code=502, detail="Math detection provider failed")

  answers = response.json().get("answers", {})
  ranges = [
    candidate
    for index, candidate in enumerate(candidates)
    if answers.get(f"candidate_{index}", {}).get("noul", 0) >= 0.7
  ]
  logger.info(
    "Jev math detection complete candidates=%s accepted=%s",
    len(candidates),
    len(ranges),
  )
  return ranges


@app.post("/api/math/detect")
async def detect_math(request: MathDetectionRequest) -> dict[str, Any]:
  return {
    "ranges": await detect_math_with_jev(request.text, request.candidates),
  }


FOLDER_SUGGEST_NONE_KEY = "none"
FOLDER_SUGGEST_MIN_PROBABILITY = 0.7
FOLDER_SUGGEST_MAX_WORDS = 1000


async def suggest_folder_with_jev(
  draft: FolderDraft,
  folders: list[FolderOption],
) -> dict[str, Any]:
  api_key = os.environ.get("OPENROUTER_API_KEY")
  if not api_key:
    raise HTTPException(status_code=503, detail="OPENROUTER_API_KEY is not configured")
  if not folders:
    return {"folderId": None, "probabilities": {}}

  criteria = {FOLDER_SUGGEST_NONE_KEY: "none of the folders"}
  folder_ids_by_key: dict[str, str] = {}
  for folder in folders:
    key = folder.path
    suffix = 2
    while key in criteria:
      key = f"{folder.path} ({suffix})"
      suffix += 1
    criteria[key] = folder.path
    folder_ids_by_key[key] = folder.id

  started = time.monotonic()
  response = await get_http_client().post(
    "https://openrouter.ai/api/alpha/decisions",
    headers={"Authorization": f"Bearer {api_key}"},
    json={
      "model": "~typesafe/jev-latest",
      "state": f"{draft.title}\n\n{' '.join(draft.text.split()[:FOLDER_SUGGEST_MAX_WORDS])}",
      "questions": {
        "folder": {
          "type": "choice",
          "instructions": (
            "Which folder should this new draft be filed in? Pick "
            f"'{FOLDER_SUGGEST_NONE_KEY}' if no folder clearly fits."
          ),
          "criteria": criteria,
        },
      },
    },
  )
  if response.is_error:
    logger.warning(
      "Jev folder suggestion failed status=%s folders=%s",
      response.status_code,
      len(folders),
    )
    raise HTTPException(status_code=502, detail="Folder suggestion provider failed")

  answer = response.json().get("answers", {}).get("folder", {})
  choice = answer.get("choice")
  probabilities = answer.get("probabilities", {})
  probability = probabilities.get(choice, 0)
  folder_id = (
    folder_ids_by_key.get(choice) if probability >= FOLDER_SUGGEST_MIN_PROBABILITY else None
  )
  logger.info(
    "Jev folder suggestion complete folders=%s choice=%r probability=%.2f "
    "confidence=%s accepted=%s latency_ms=%d",
    len(folders),
    choice,
    probability,
    answer.get("confidence"),
    folder_id is not None,
    (time.monotonic() - started) * 1000,
  )
  return {
    "folderId": folder_id,
    "probabilities": {
      folder_ids_by_key.get(key, key): value for key, value in probabilities.items()
    },
  }


@app.post("/api/folders/suggest")
async def suggest_folder(request: FolderSuggestRequest) -> dict[str, Any]:
  return await suggest_folder_with_jev(request.draft, request.folders)


@app.get("/api/google-docs/oauth/start")
async def google_oauth_start(request: Request) -> RedirectResponse:
  store = get_google_session_store()
  session_id = request.cookies.get(GOOGLE_SESSION_COOKIE)
  if not session_id or not store.session_exists(session_id):
    session_id = store.create_session()
  state = store.create_oauth_attempt(session_id)
  query = urlencode({
    "client_id": os.environ["GOOGLE_OAUTH_CLIENT_ID"],
    "redirect_uri": GOOGLE_OAUTH_REDIRECT_URI,
    "response_type": "code",
    "access_type": "offline",
    "prompt": "consent",
    "scope": "openid email https://www.googleapis.com/auth/documents",
    "state": state,
  })
  response = RedirectResponse(f"https://accounts.google.com/o/oauth2/v2/auth?{query}")
  response.set_cookie(
    GOOGLE_SESSION_COOKIE,
    session_id,
    max_age=SESSION_MAX_AGE_S,
    httponly=True,
    secure=request.url.scheme == "https",
    samesite="lax",
  )
  return response


def oauth_result_response(kind: str, email: str | None = None) -> HTMLResponse:
  return HTMLResponse(
    render_oauth_result_page(kind, email),
    status_code=200 if kind == "success" else 400,
    headers={"Cache-Control": "no-store"},
  )


@app.get("/api/google-docs/oauth/callback", response_class=HTMLResponse)
async def google_oauth_callback(
  request: Request,
  code: str | None = None,
  state: str | None = None,
  error: str | None = None,
) -> HTMLResponse:
  if error:
    print(f"[GOOGLE OAUTH] callback kind=cancelled google_error={error}")
    return oauth_result_response("cancelled")
  session_id = request.cookies.get(GOOGLE_SESSION_COOKIE)
  store = get_google_session_store()
  if not code or not state or not session_id or not store.consume_oauth_attempt(session_id, state):
    print(f"[GOOGLE OAUTH] callback kind=expired code_present={bool(code)} session_cookie_present={bool(session_id)}")
    return oauth_result_response("expired")
  response = await get_http_client().post(
    "https://oauth2.googleapis.com/token",
    data={
      "client_id": os.environ["GOOGLE_OAUTH_CLIENT_ID"],
      "client_secret": os.environ["GOOGLE_OAUTH_CLIENT_SECRET"],
      "code": code,
      "grant_type": "authorization_code",
      "redirect_uri": GOOGLE_OAUTH_REDIRECT_URI,
    },
  )
  if response.is_error:
    raise HTTPException(status_code=response.status_code, detail=response.text)
  tokens = response.json()
  refresh_token = tokens.get("refresh_token")
  if not refresh_token:
    print("[GOOGLE OAUTH] callback kind=norefresh")
    return oauth_result_response("norefresh")
  store.save_refresh_token(session_id, refresh_token)
  email = verified_email_from_id_token(tokens.get("id_token"))
  if email:
    store.save_email(session_id, email)
  print(f"[GOOGLE OAUTH] connected email_captured={email is not None}")
  clear_access_token(session_id)
  return oauth_result_response("success", email)


@app.get("/api/google-docs/session")
async def google_session(request: Request) -> dict[str, bool]:
  session_id = request.cookies.get(GOOGLE_SESSION_COOKIE)
  connected = bool(session_id) and get_google_session_store().get_refresh_token(session_id) is not None
  print(f"[GOOGLE SESSION] connected={connected}")
  return {"connected": connected}


async def fetch_google_document(
  session_id: str, document_id: str = GOOGLE_DOCS_DOCUMENT_ID
) -> dict[str, Any]:
  token = await get_access_token(session_id)
  response = await get_http_client().get(
    f"https://docs.googleapis.com/v1/documents/{document_id}",
    headers={"Authorization": f"Bearer {token}"},
  )
  if response.is_error:
    try:
      detail = response.json().get("error", {}).get("message", response.text)
    except Exception:
      detail = response.text
    raise HTTPException(status_code=response.status_code, detail=detail)
  return response.json()


async def fetch_google_revision(
  session_id: str, document_id: str = GOOGLE_DOCS_DOCUMENT_ID
) -> str | None:
  token = await get_access_token(session_id)
  response = await get_http_client().get(
    f"https://docs.googleapis.com/v1/documents/{document_id}",
    params={"fields": "revisionId"},
    headers={"Authorization": f"Bearer {token}"},
  )
  if response.is_error:
    try:
      detail = response.json().get("error", {}).get("message", response.text)
    except Exception:
      detail = response.text
    raise HTTPException(status_code=response.status_code, detail=detail)
  return response.json().get("revisionId")


async def fetch_google_document_title(
  session_id: str, document_id: str = GOOGLE_DOCS_DOCUMENT_ID
) -> str:
  token = await get_access_token(session_id)
  response = await get_http_client().get(
    f"https://docs.googleapis.com/v1/documents/{document_id}",
    params={"fields": "title"},
    headers={"Authorization": f"Bearer {token}"},
  )
  if response.is_error:
    try:
      detail = response.json().get("error", {}).get("message", response.text)
    except Exception:
      detail = response.text
    raise HTTPException(status_code=response.status_code, detail=detail)
  return response.json().get("title", "")


async def create_google_document(session_id: str, title: str) -> dict[str, Any]:
  token = await get_access_token(session_id)
  response = await get_http_client().post(
    "https://docs.googleapis.com/v1/documents",
    json={"title": title},
    headers={"Authorization": f"Bearer {token}"},
  )
  if response.is_error:
    try:
      detail = response.json().get("error", {}).get("message", response.text)
    except Exception:
      detail = response.text
    raise HTTPException(status_code=response.status_code, detail=detail)
  return response.json()


@app.post("/api/google-docs/create")
async def api_google_docs_create(
  request: Request, body: GoogleDocsCreateRequest
) -> dict[str, str | None]:
  title = body.title.strip() or "Untitled"
  try:
    document = await create_google_document(require_google_session(request), title)
  except HTTPException:
    raise
  except Exception as exc:
    raise HTTPException(status_code=500, detail=str(exc)) from exc
  print(f"[GDocs Create BE] Created document {document['documentId']} titled {title!r}")
  return {
    "documentId": document["documentId"],
    "revisionId": document.get("revisionId"),
    "title": document.get("title", title),
  }


@app.get("/api/google-docs/document")
async def api_google_docs_document(
  request: Request, documentId: str = GOOGLE_DOCS_DOCUMENT_ID
) -> dict[str, Any]:
  try:
    document = await fetch_google_document(require_google_session(request), documentId)
    return {"revisionId": document.get("revisionId"), "document": document}
  except HTTPException:
    raise
  except Exception as exc:
    raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.get("/api/google-docs/revision")
async def api_google_docs_revision(
  request: Request, documentId: str = GOOGLE_DOCS_DOCUMENT_ID,
  tabId: str = "", background: bool = False, idleSeconds: float = 0.0,
) -> dict[str, str | bool | None]:
  try:
    session_id = require_google_session(request)
    if not tabId or len(tabId) > 100 or idleSeconds < 0 or idleSeconds > 86400:
      raise HTTPException(status_code=422, detail="Invalid revision polling metadata")
    if not await reserve_revision_read(session_id, documentId, tabId, background, idleSeconds):
      return {"checked": False, "revisionId": None}
    return {"checked": True, "revisionId": await fetch_google_revision(session_id, documentId)}
  except HTTPException:
    raise
  except Exception as exc:
    raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.get("/api/google-docs/title")
async def api_google_docs_title(
  request: Request, documentId: str = GOOGLE_DOCS_DOCUMENT_ID
) -> dict[str, str]:
  try:
    return {
      "title": await fetch_google_document_title(require_google_session(request), documentId)
    }
  except HTTPException:
    raise
  except Exception as exc:
    raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.get("/api/chat/model")
async def api_chat_model(request: Request) -> dict[str, str]:
  return {"model": resolve_chat_model(request, DEFAULT_MODEL)}


@app.post("/api/chat")
async def api_chat(request: Request, body: ChatRequest) -> StreamingResponse:
  if REQUIRE_OPENROUTER_FREE_MODEL and body.model != DEFAULT_MODEL:
    raise HTTPException(
      status_code=403,
      detail=f"Only the {DEFAULT_MODEL} model is allowed",
    )
  model = resolve_chat_model(request, body.model)
  require_codex_login(model)

  message = body.message.strip()
  if not message:
    raise HTTPException(status_code=400, detail="message is required")

  queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
  loop = asyncio.get_running_loop()

  def emit(event: dict[str, Any]) -> None:
    loop.call_soon_threadsafe(queue.put_nowait, event)

  def run() -> None:
    try:
      prior = []
      for m in body.messages:
        item: dict[str, Any] = {
          "role": m.role,
          "content": m.content,
          "draft_text": m.draft_text,
        }
        if m.selection is not None:
          item["selection"] = {"from": m.selection.from_, "to": m.selection.to}
        prior.append(item)
      sel = None
      if body.selection is not None:
        sel = {"from": body.selection.from_, "to": body.selection.to}
      cost_out: dict[str, float] = {}
      summary_out: dict[str, str | None] = {}
      reply = ""
      for kind, delta in chat_draft_stream(
        draft_text=body.draft_text,
        message=message,
        messages=prior,
        selection=sel,
        conflict_context=body.conflict_context,
        model=model,
        _cost_out=cost_out,
        _summary_out=summary_out,
      ):
        if kind == "thinking":
          emit({"type": "thinking_delta", "delta": delta})
        elif kind == "text":
          reply += delta
          emit({"type": "delta", "delta": delta})

      cost = float(cost_out.get("cost", 0.0))
      summary = summary_out.get("summary")
      emit({
        "type": "done",
        "reply": reply,
        "cost": cost,
        "model": model,
        "reasoning_summary": summary,
      })
    except Exception as exc:  # noqa: BLE001 — surface LM/runtime errors to UI
      logger.exception(
        "chat request failed: model=%s prior_messages=%d draft_chars=%d",
        model, len(body.messages), len(body.draft_text),
      )
      emit({"type": "error", "detail": str(exc)})

  async def generate():
    task = asyncio.create_task(asyncio.to_thread(run))
    try:
      while True:
        event = await queue.get()
        yield json.dumps(event) + "\n"
        if event.get("type") in ("done", "error"):
          break
    finally:
      await task

  return StreamingResponse(generate(), media_type="application/x-ndjson")


@app.post("/api/google-docs/batch-update")
async def api_google_docs_batch_update(
  request: Request, body: GoogleDocsBatchUpdateRequest
) -> dict[str, Any]:
  if not body.document_id:
    raise HTTPException(status_code=400, detail="documentId is required")
  session_id = require_google_session(request)
  if not body.requests:
    return {"status": "ok", "message": "No requests to process"}

  t_start = time.perf_counter()

  try:
    token = await get_access_token(session_id)
    client = get_http_client()

    url = f"https://docs.googleapis.com/v1/documents/{body.document_id}:batchUpdate"
    headers = {
      "Authorization": f"Bearer {token}",
      "Content-Type": "application/json",
    }

    t_gate_start = time.perf_counter()
    rate_waited = await acquire_write_slot()
    t_req_start = time.perf_counter()
    google_body: dict[str, Any] = {"requests": body.requests}
    if body.target_revision_id:
      google_body["writeControl"] = {"targetRevisionId": body.target_revision_id}
    response = await client.post(url, json=google_body, headers=headers)
    t_req_done = time.perf_counter()

    print(
      f"[GDocs Sync BE] Total: {(t_req_done - t_start)*1000:.1f}ms | "
      f"Token Check: {(t_gate_start - t_start)*1000:.1f}ms | "
      f"Rate Wait: {rate_waited*1000:.1f}ms | "
      f"Google REST API: {(t_req_done - t_req_start)*1000:.1f}ms"
    )

    if response.is_error:
      try:
        err_detail = response.json().get("error", {}).get("message", response.text)
      except Exception:
        err_detail = response.text
      raise HTTPException(status_code=response.status_code, detail=err_detail)

    return response.json()
  except HTTPException:
    raise
  except Exception as exc:
    raise HTTPException(status_code=500, detail=str(exc)) from exc


def index_response() -> FileResponse:
  index_path = STATIC_DIR / "index.html"
  if not index_path.is_file():
    raise HTTPException(status_code=404, detail="UI not found")
  index_html = index_path.read_text(encoding="utf-8")
  stylesheet = re.search(r'<link rel="stylesheet" crossorigin href="([^"]+\.css)">', index_html)
  headers = {}
  if stylesheet:
    headers["Link"] = f'<{stylesheet.group(1)}>; rel=preload; as=style; fetchpriority=high'
  return FileResponse(index_path, headers=headers)


@app.get("/")
def index() -> FileResponse:
  return index_response()


@app.get("/drafts/{draft_id}")
def draft(draft_id: str) -> FileResponse:
  del draft_id
  return index_response()


if STATIC_DIR.is_dir():
  app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


def run_server(*, host: str = "127.0.0.1", port: int = 8765, open_browser: bool = True) -> None:
  import threading
  import time
  import webbrowser

  import uvicorn

  load_dotenv()
  configure_tracing()

  if open_browser:
    def _open() -> None:
      time.sleep(0.6)
      webbrowser.open(f"http://{host}:{port}/")

    threading.Thread(target=_open, daemon=True).start()

  uvicorn.run(app, host=host, port=port, log_level="info")
