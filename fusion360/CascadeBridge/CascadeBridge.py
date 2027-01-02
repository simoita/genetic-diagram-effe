# -*- coding: utf-8 -*-
"""
Cascade Bridge - ponte bidirezionale tra "Diagramma Cascata" e Fusion 360.

Cosa fa:
  * carica il diagramma da Supabase (stesso progetto dell'app web) o da un
    file "ponte" JSON esportato dall'app;
  * crea/aggiorna i parametri utente di Fusion con i 5 parametri globali;
  * se un parametro viene rinominato, rinomina il parametro Fusion: Fusion
    aggiorna automaticamente tutte le espressioni che lo usano;
  * legge i valori da Fusion e li riscrive nel diagramma (e su Supabase);
  * collega i file delle varianti e li inserisce nel modello (STEP, IGES,
    SAT, SMT, F3D, DXF).

L'add-in non contiene chiavi segrete: usa la chiave publishable/anon gia'
pubblica nel progetto Supabase.
"""

import adsk.core
import adsk.fusion

import csv
import hashlib
import io
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
import traceback
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid

# --------------------------------------------------------------------------
# Costanti
# --------------------------------------------------------------------------

ADDIN_DIR = os.path.dirname(os.path.realpath(__file__))
PALETTE_DIR = os.path.join(ADDIN_DIR, 'palette')
DATA_DIR = os.path.join(os.path.expanduser('~'), 'CascadeBridge')
SETTINGS_FILE = os.path.join(DATA_DIR, 'settings.json')
CACHE_FILE = os.path.join(DATA_DIR, 'last_bridge.json')
LOG_FILE = os.path.join(DATA_DIR, 'log.txt')
EXPORT_DIR = os.path.join(DATA_DIR, 'exports')

PALETTE_ID = 'CascadeBridgePalette'
PALETTE_NAME = 'Cascade Bridge'
CMD_ID = 'CascadeBridgeShow'
CMD_NAME = 'Cascade Bridge'
PANEL_ID = 'SolidScriptsAddinsPanel'
# Icona del diagramma per il pulsante dell'add-in (cartella con 16x16, 32x32, 64x64).
ICON_FOLDER = os.path.join(ADDIN_DIR, 'resources')

DEFAULT_DIAGRAM_ID = '00000000-0000-0000-0000-000000000000'
# Configurazione pubblica del diagramma condiviso: gli stessi valori publici
# di supabase-config.js e di app.js. Cosi' l'add-in si collega al cloud appena
# installato, senza caricare nessun file JSON e senza impostare cartelle.
DEFAULT_SUPABASE_URL = 'https://siybpiiibtkoolergbcg.supabase.co'
DEFAULT_SUPABASE_KEY = 'sb_publishable_uWCXM2Uttv-qvcMUUrAmhg_BSAZaKgf'
# Configurazione pubblica del progetto Appwrite di Baricentro (nessuna chiave segreta).
DEFAULT_BARICENTRO_ENDPOINT = 'https://fra.cloud.appwrite.io/v1'
DEFAULT_BARICENTRO_PROJECT = '6b380e09003ca942cd5c'
BARICENTRO_LOGIN_EMAIL = 'simone@baricentro.local'
BARICENTRO_STEP_SETTINGS = os.path.join(os.path.expanduser('~'), 'BaricentroStep', 'settings.json')
DEFAULT_NAMES = ['Parametro A', 'Parametro B', 'Parametro C', 'Parametro D', 'Parametro E']
SYNC_GROUP = 'CascadeBridge'
SYNC_ATTR = 'param_map'

DEFAULT_SETTINGS = {
    'project_dir': '',
    'supabase_url': DEFAULT_SUPABASE_URL,
    'supabase_key': DEFAULT_SUPABASE_KEY,
    'diagram_id': DEFAULT_DIAGRAM_ID,
    'unit': 'mm',
    'auto_rename': True,
    'auto_refresh': True,
    'variant_files': {},
    'last_page_id': '',
    'last_part_id': '',
    'baricentro_endpoint': DEFAULT_BARICENTRO_ENDPOINT,
    'baricentro_project': DEFAULT_BARICENTRO_PROJECT,
    'baricentro_password': '',
    'baricentro_db': 'baricentro',
    'baricentro_bucket': 'baricentro-files',
    'baricentro_last_sent': '',
    'baricentro_last_name': '',
    'baricentro_parts': {}
}

_handlers = []
_app = None
_ui = None
_settings = None
_bridge = None
_selected_page = None
_selected_part = None
_last_log = []
_clock = {'wall': 0, 'counter': 0}
_saved_handler = None
_activated_handler = None
_follow_doc_key = None
_follow_empty_key = ''
_baricentro_parts_cache = {'at': 0.0, 'map': {}}


# --------------------------------------------------------------------------
# Utilità generali
# --------------------------------------------------------------------------

def _ensure_dirs():
    for folder in (DATA_DIR, EXPORT_DIR):
        try:
            if not os.path.isdir(folder):
                os.makedirs(folder)
        except Exception:
            pass


def _log(text, level='info'):
    entry = {
        'time': time.strftime('%H:%M:%S'),
        'level': level,
        'text': str(text)
    }
    _last_log.append(entry)
    if len(_last_log) > 60:
        del _last_log[:-60]
    try:
        print('[Cascade Bridge] {}'.format(text))
    except Exception:
        pass
    try:
        if not os.path.isdir(DATA_DIR):
            os.makedirs(DATA_DIR)
        if os.path.isfile(LOG_FILE) and os.path.getsize(LOG_FILE) > 300000:
            os.remove(LOG_FILE)
        with io.open(LOG_FILE, 'a', encoding='utf-8') as handle:
            handle.write('{} {} {}\n'.format(time.strftime('%Y-%m-%d %H:%M:%S'), level, text))
    except Exception:
        pass


def _now_iso():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def _next_stamp():
    now = int(time.time() * 1000)
    if now > _clock['wall']:
        _clock['wall'] = now
        _clock['counter'] = 0
    else:
        _clock['counter'] += 1
    return [_clock['wall'], _clock['counter'], 'fusion_addin']


def _deep_copy(value):
    try:
        return json.loads(json.dumps(value))
    except Exception:
        return value


def _read_json_file(path):
    with io.open(path, 'r', encoding='utf-8') as handle:
        return json.load(handle)


def _write_json_file(path, value):
    folder = os.path.dirname(path)
    if folder and not os.path.isdir(folder):
        os.makedirs(folder)
    with io.open(path, 'w', encoding='utf-8') as handle:
        handle.write(json.dumps(value, ensure_ascii=False, indent=2))


# --------------------------------------------------------------------------
# Impostazioni e configurazione
# --------------------------------------------------------------------------

def _load_settings():
    global _settings
    _ensure_dirs()
    data = dict(DEFAULT_SETTINGS)
    try:
        if os.path.isfile(SETTINGS_FILE):
            saved = _read_json_file(SETTINGS_FILE)
            if isinstance(saved, dict):
                data.update(saved)
    except Exception:
        _log('Impostazioni non leggibili: {}'.format(traceback.format_exc()), 'warn')
    if not isinstance(data.get('variant_files'), dict):
        data['variant_files'] = {}
    if not str(data.get('supabase_url') or '').strip():
        data['supabase_url'] = DEFAULT_SUPABASE_URL
    if not str(data.get('supabase_key') or '').strip():
        data['supabase_key'] = DEFAULT_SUPABASE_KEY
    if not isinstance(data.get('diagram_id'), str) or not data.get('diagram_id'):
        data['diagram_id'] = DEFAULT_DIAGRAM_ID
    # Endpoint e Project ID sono pubblici e fissi: non servono chiavi API.
    data['baricentro_endpoint'] = DEFAULT_BARICENTRO_ENDPOINT
    data['baricentro_project'] = DEFAULT_BARICENTRO_PROJECT
    data.pop('baricentro_key', None)
    for key, fallback in (
        ('baricentro_password', ''),
        ('baricentro_db', 'baricentro'),
        ('baricentro_bucket', 'baricentro-files'),
        ('baricentro_last_sent', ''),
        ('baricentro_last_name', ''),
    ):
        if key not in data or data.get(key) is None:
            data[key] = fallback
        elif key != 'baricentro_password' and not str(data.get(key) or '').strip():
            data[key] = fallback
    if not isinstance(data.get('baricentro_parts'), dict):
        data['baricentro_parts'] = {}
    _settings = data


def _save_settings():
    try:
        _write_json_file(SETTINGS_FILE, _settings)
    except Exception:
        _log('Impostazioni non salvate: {}'.format(traceback.format_exc()), 'warn')


def _project_config(folder):
    info = {}
    folder = (folder or '').strip()
    if not folder:
        return info
    config_path = os.path.join(folder, 'supabase-config.js')
    try:
        if os.path.isfile(config_path):
            text = io.open(config_path, 'r', encoding='utf-8', errors='ignore').read()
            match = re.search(r"url\s*:\s*['\"]([^'\"]+)['\"]", text)
            if match:
                info['url'] = match.group(1).strip().rstrip('/')
            match = re.search(r"(?:anonKey|anon_key|key)\s*:\s*['\"]([^'\"]+)['\"]", text)
            if match:
                info['key'] = match.group(1).strip()
    except Exception:
        pass
    app_path = os.path.join(folder, 'app.js')
    try:
        if os.path.isfile(app_path):
            text = io.open(app_path, 'r', encoding='utf-8', errors='ignore').read()
            match = re.search(r"CLOUD_DIAGRAM_ID\s*=\s*['\"]([^'\"]+)['\"]", text)
            if match:
                info['diagram_id'] = match.group(1).strip()
    except Exception:
        pass
    return info


def _cloud_settings():
    url = (_settings.get('supabase_url') or '').strip().rstrip('/')
    key = (_settings.get('supabase_key') or '').strip()
    diagram_id = (_settings.get('diagram_id') or '').strip()
    info = {}
    if not url or not key or not diagram_id or diagram_id == DEFAULT_DIAGRAM_ID:
        info = _project_config(_settings.get('project_dir'))
    url = url or info.get('url', '')
    key = key or info.get('key', '')
    if not diagram_id or diagram_id == DEFAULT_DIAGRAM_ID:
        diagram_id = info.get('diagram_id') or diagram_id or DEFAULT_DIAGRAM_ID
    return url, key, diagram_id


def _cloud_ready():
    url, key, _diagram_id = _cloud_settings()
    return bool(url and key)


def _http_json(method, url, headers, body=None):
    data = None
    if body is not None:
        data = _json_safe_dumps(body).encode('utf-8')
    request = urllib.request.Request(url, data=data, method=method)
    for name, value in headers.items():
        request.add_header(name, value)
    try:
        with urllib.request.urlopen(request, timeout=25) as response:
            raw = response.read().decode('utf-8')
    except urllib.error.HTTPError as exc:
        detail = ''
        try:
            detail = exc.read().decode('utf-8')[:500]
        except Exception:
            pass
        raise RuntimeError('Supabase HTTP {}: {}'.format(exc.code, detail or exc.reason))
    except urllib.error.URLError as exc:
        raise RuntimeError('Connessione a Supabase non riuscita: {}'.format(exc.reason))
    if not raw.strip():
        return []
    return json.loads(raw)


def _fetch_cloud_row():
    url, key, diagram_id = _cloud_settings()
    if not url or not key:
        raise RuntimeError('Supabase non configurato: apri Impostazioni e inserisci URL e anon key (oppure scegli la cartella del progetto).')
    endpoint = '{}/rest/v1/diagrams?id=eq.{}&select=name,state,updated_at'.format(
        url, urllib.parse.quote(diagram_id, safe=''))
    rows = _http_json('GET', endpoint, {
        'apikey': key,
        'Authorization': 'Bearer ' + key,
        'Accept': 'application/json'
    })
    if not rows:
        raise RuntimeError('Diagramma non trovato nel cloud (id {}). Controlla l\'ID diagramma.'.format(diagram_id))
    row = rows[0]
    if not _valid_state(row.get('state')):
        raise RuntimeError('Il diagramma nel cloud e\' vuoto o non valido. Aprilo nell\'app web e salva almeno una pagina.')
    return row


def _patch_cloud_row(state, expected_updated_at, name):
    url, key, diagram_id = _cloud_settings()
    endpoint = '{}/rest/v1/diagrams?id=eq.{}&updated_at=eq.{}'.format(
        url,
        urllib.parse.quote(diagram_id, safe=''),
        urllib.parse.quote(str(expected_updated_at or ''), safe=''))
    rows = _http_json('PATCH', endpoint, {
        'apikey': key,
        'Authorization': 'Bearer ' + key,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Prefer': 'return=representation'
    }, {
        'name': name or 'Diagramma Cascata',
        'state': state,
        'updated_at': _now_iso()
    })
    if not rows:
        return None
    return rows[0]


# --------------------------------------------------------------------------
# Baricentro: caricamento STEP diretto su Appwrite Cloud
# --------------------------------------------------------------------------

_baricentro_session = {'password': '', 'cookie': ''}


def _baricentro_settings():
    return {
        'endpoint': str(_settings.get('baricentro_endpoint') or DEFAULT_BARICENTRO_ENDPOINT).strip().rstrip('/'),
        'project': str(_settings.get('baricentro_project') or DEFAULT_BARICENTRO_PROJECT).strip(),
        'db': str(_settings.get('baricentro_db') or 'baricentro').strip() or 'baricentro',
        'bucket': str(_settings.get('baricentro_bucket') or 'baricentro-files').strip() or 'baricentro-files',
    }


def _baricentro_password():
    password = str(_settings.get('baricentro_password') or '').strip()
    if password:
        return password
    # Stessa password dell'add-in Baricentro STEP: si inserisce una sola volta.
    try:
        if os.path.isfile(BARICENTRO_STEP_SETTINGS):
            data = _read_json_file(BARICENTRO_STEP_SETTINGS)
            if isinstance(data, dict):
                return str(data.get('password') or '').strip()
    except Exception:
        pass
    return ''


def _baricentro_ready():
    cfg = _baricentro_settings()
    return bool(cfg['endpoint'] and cfg['project'] and _baricentro_password())


def _baricentro_login(force=False):
    password = _baricentro_password()
    if not password:
        raise RuntimeError('Password Baricentro mancante: inseriscila nella scheda Baricentro.')
    if not force and _baricentro_session.get('password') == password and _baricentro_session.get('cookie'):
        return _baricentro_session['cookie']
    cfg = _baricentro_settings()
    body = json.dumps({'email': BARICENTRO_LOGIN_EMAIL, 'password': password}).encode('utf-8')
    request = urllib.request.Request(cfg['endpoint'] + '/account/sessions/email', data=body, method='POST')
    request.add_header('X-Appwrite-Project', cfg['project'])
    request.add_header('Content-Type', 'application/json')
    request.add_header('Accept', 'application/json')
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            cookies = response.headers.get_all('Set-Cookie') or []
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            _baricentro_session.update({'password': '', 'cookie': ''})
            raise RuntimeError('Password di Baricentro non corretta.')
        raise RuntimeError('Accesso a Baricentro non riuscito (HTTP {}).'.format(exc.code))
    except urllib.error.URLError as exc:
        raise RuntimeError('Connessione a Baricentro non riuscita: {}'.format(exc.reason))
    target = 'a_session_' + cfg['project']
    for item in cookies:
        name, _sep, rest = item.partition('=')
        if name.strip() == target:
            cookie = target + '=' + rest.split(';', 1)[0]
            _baricentro_session.update({'password': password, 'cookie': cookie})
            return cookie
    raise RuntimeError('Accesso a Baricentro riuscito ma sessione mancante.')


def _baricentro_request(method, path, body=None, timeout=60):
    cfg = _baricentro_settings()
    if not (cfg['endpoint'] and cfg['project']):
        raise RuntimeError('Baricentro non configurato.')
    if not _baricentro_password():
        raise RuntimeError('Password Baricentro mancante: inseriscila nella scheda Baricentro.')
    data = None
    if body is not None:
        data = _json_safe_dumps(body).encode('utf-8')
    raw = ''
    for attempt in range(2):
        headers = {
            'X-Appwrite-Project': cfg['project'],
            'Accept': 'application/json',
        }
        headers['Cookie'] = _baricentro_login(force=(attempt > 0))
        if data is not None:
            headers['Content-Type'] = 'application/json'
        request = urllib.request.Request(cfg['endpoint'] + path, data=data, method=method)
        for name, value in headers.items():
            request.add_header(name, value)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                raw = response.read().decode('utf-8')
            break
        except urllib.error.HTTPError as exc:
            if exc.code == 401 and attempt == 0:
                continue
            detail = ''
            try:
                payload = json.loads(exc.read().decode('utf-8'))
                detail = payload.get('message') or ''
            except Exception:
                pass
            if exc.code in (401, 403):
                raise RuntimeError('Accesso a Baricentro non autorizzato (HTTP {}). Controlla la password.'.format(exc.code))
            if exc.code == 404:
                raise RuntimeError('Baricentro: struttura cloud non trovata. Apri Baricentro > Cloud > Crea struttura e collega.')
            raise RuntimeError('Appwrite HTTP {}: {}'.format(exc.code, detail or exc.reason))
        except urllib.error.URLError as exc:
            raise RuntimeError('Connessione ad Appwrite non riuscita: {}'.format(exc.reason))
    if not raw.strip():
        return {}
    try:
        return json.loads(raw)
    except Exception:
        return {}


def _baricentro_test():
    cfg = _baricentro_settings()
    query = urllib.parse.quote(json.dumps({'method': 'limit', 'values': [1]}), safe='')
    path = '/tablesdb/{}/tables/machines/rows?queries%5B%5D={}'.format(
        urllib.parse.quote(cfg['db'], safe=''),
        query,
    )
    _baricentro_request('GET', path)
    return True


def _baricentro_upload_step(file_path, file_id, file_name):
    cfg = _baricentro_settings()
    boundary = '----CascadeBridge' + uuid.uuid4().hex
    with io.open(file_path, 'rb') as handle:
        content = handle.read()
    parts = []

    def add_field(name, value):
        parts.append(('--' + boundary + '\r\n').encode('utf-8'))
        parts.append(('Content-Disposition: form-data; name="{}"\r\n\r\n'.format(name)).encode('utf-8'))
        parts.append(str(value).encode('utf-8'))
        parts.append(b'\r\n')

    add_field('fileId', file_id)
    add_field('permissions[]', 'read("team:baricentro")')
    add_field('permissions[]', 'update("team:baricentro")')
    add_field('permissions[]', 'delete("team:baricentro")')
    parts.append(('--' + boundary + '\r\n').encode('utf-8'))
    safe_name = re.sub(r'[^A-Za-z0-9._ -]+', '_', str(file_name or 'parte.step')).strip() or 'parte.step'
    parts.append(('Content-Disposition: form-data; name="file"; filename="{}"\r\n'.format(safe_name)).encode('utf-8'))
    parts.append(b'Content-Type: application/step\r\n\r\n')
    parts.append(content)
    parts.append(b'\r\n')
    parts.append(('--' + boundary + '--\r\n').encode('utf-8'))
    body = b''.join(parts)
    url = cfg['endpoint'] + '/storage/buckets/{}/files'.format(urllib.parse.quote(cfg['bucket'], safe=''))
    raw = ''
    for attempt in range(2):
        headers = {
            'X-Appwrite-Project': cfg['project'],
            'Content-Type': 'multipart/form-data; boundary=' + boundary,
            'Accept': 'application/json',
        }
        headers['Cookie'] = _baricentro_login(force=(attempt > 0))
        request = urllib.request.Request(url, data=body, method='POST')
        for name, value in headers.items():
            request.add_header(name, value)
        try:
            with urllib.request.urlopen(request, timeout=180) as response:
                raw = response.read().decode('utf-8')
            break
        except urllib.error.HTTPError as exc:
            if exc.code == 401 and attempt == 0:
                continue
            detail = ''
            try:
                payload = json.loads(exc.read().decode('utf-8'))
                detail = payload.get('message') or ''
            except Exception:
                pass
            raise RuntimeError('Caricamento STEP non riuscito (HTTP {}): {}'.format(exc.code, detail or exc.reason))
        except urllib.error.URLError as exc:
            raise RuntimeError('Connessione ad Appwrite non riuscita: {}'.format(exc.reason))
    if not raw.strip():
        return {}
    try:
        return json.loads(raw)
    except Exception:
        return {}


def _baricentro_delete_file(file_id):
    cfg = _baricentro_settings()
    try:
        path = '/storage/buckets/{}/files/{}'.format(
            urllib.parse.quote(cfg['bucket'], safe=''),
            urllib.parse.quote(file_id, safe=''),
        )
        _baricentro_request('DELETE', path)
    except Exception:
        pass


def _export_active_design_step(destination):
    design = _get_design()
    manager = design.exportManager
    options = manager.createSTEPExportOptions(destination)
    manager.execute(options)
    if not os.path.isfile(destination) or os.path.getsize(destination) < 20:
        raise RuntimeError('Fusion non ha creato il file STEP: esportazione non riuscita.')
    return destination


def _norm_part_name(value):
    text = unicodedata.normalize('NFD', str(value or ''))
    text = ''.join(ch for ch in text if unicodedata.category(ch) != 'Mn')
    text = text.strip().lower()
    text = re.sub(r'\.(step|stp)$', '', text)
    return re.sub(r'\s+', ' ', text)


def _norm_status(value):
    text = str(value or '').strip().lower()
    return text if text in ('todo', 'in-progress', 'done', 'failed', 'cancelled') else 'todo'


def _page_link_context(page):
    """Indice di zone e parti di una pagina per riconoscere le copie di passaggio."""
    index = {}
    parts_by_box = {}
    if not isinstance(page, dict):
        return {'index': index, 'partsByBox': parts_by_box}
    for phase in page.get('phases') or []:
        if not isinstance(phase, dict):
            continue
        for level in phase.get('levels') or []:
            if not isinstance(level, dict):
                continue
            for box in level.get('boxes') or []:
                if isinstance(box, dict) and box.get('id'):
                    index[box.get('id')] = {'phase': phase, 'level': level, 'box': box}
    for conn in page.get('connections') or []:
        if not isinstance(conn, dict) or conn.get('disconnected'):
            continue
        bid = conn.get('targetBoxId')
        if bid:
            parts_by_box.setdefault(bid, []).append(conn)
    for arr in parts_by_box.values():
        arr.sort(key=lambda item: item.get('_multiIndex') or 0)
    return {'index': index, 'partsByBox': parts_by_box}


def _single_zone_first_box(level):
    if not isinstance(level, dict) or level.get('singleModification') is not True:
        return None
    active = [b for b in (level.get('boxes') or [])
              if isinstance(b, dict) and _norm_status(b.get('status')) != 'failed']
    return active[0] if active else None


def _source_part_from_parts(parts_by_box, conn, box_index, depth=0):
    if not isinstance(conn, dict):
        return None
    parts = parts_by_box.get(conn.get('srcBoxId')) or []
    if not parts:
        return None
    try:
        pos = int(conn.get('srcSpaceIndex') or 0) % len(parts)
    except Exception:
        pos = 0
    src = parts[pos]
    info = box_index.get(conn.get('srcBoxId'))
    if info and info.get('box', {}).get('obligation') is True:
        if depth >= 20:
            return None
        return _source_part_from_parts(parts_by_box, src, box_index, depth + 1)
    return src


def _pass_through_source(page, conn, ctx=None):
    """Sorgente di una copia di passaggio (prima modifica di una zona singola)."""
    if not isinstance(page, dict) or not isinstance(conn, dict):
        return None
    ctx = ctx or _page_link_context(page)
    info = ctx['index'].get(conn.get('targetBoxId'))
    if not info:
        return None
    first = _single_zone_first_box(info.get('level'))
    if not first or first.get('id') != info.get('box', {}).get('id'):
        return None
    return _source_part_from_parts(ctx['partsByBox'], conn, ctx['index'])


def _pass_through_child(page, conn, ctx=None):
    """Copia di passaggio della stessa parte, se la sorgente e' in zona singola."""
    if not isinstance(page, dict) or not isinstance(conn, dict):
        return None
    ctx = ctx or _page_link_context(page)
    for other in page.get('connections') or []:
        if not isinstance(other, dict) or other.get('disconnected'):
            continue
        if other.get('id') == conn.get('id'):
            continue
        src = _pass_through_source(page, other, ctx)
        if src is not None and src.get('id') == conn.get('id'):
            return other
    return None


def _owner_conn(page, conn, ctx=None):
    """Parte attuale per l'add-in: tra due omonime vale la copia di passaggio."""
    child = _pass_through_child(page, conn, ctx)
    return child if child is not None else conn


def _duplicate_conns(page, conn, ctx=None):
    """Le altre parti omonime legate alla stessa copia di passaggio."""
    if not isinstance(page, dict) or not isinstance(conn, dict):
        return []
    ctx = ctx or _page_link_context(page)
    src = _pass_through_source(page, conn, ctx)
    if src is not None and src.get('id') != conn.get('id'):
        return [src]
    kids = []
    for other in page.get('connections') or []:
        if not isinstance(other, dict) or other.get('disconnected'):
            continue
        if other.get('id') == conn.get('id'):
            continue
        s = _pass_through_source(page, other, ctx)
        if s is not None and s.get('id') == conn.get('id'):
            kids.append(other)
    return kids


def _collapsed_source_map(page):
    """Sorgenti da nascondere nella palette: al loro posto c'è la copia di passaggio."""
    hidden = {}
    if not isinstance(page, dict):
        return hidden
    ctx = _page_link_context(page)
    for conn in page.get('connections') or []:
        if not isinstance(conn, dict) or conn.get('disconnected'):
            continue
        if not _part_name(conn):
            continue
        child = _pass_through_child(page, conn, ctx)
        if child is not None and _part_name(child):
            sid = str(conn.get('id') or '')
            cid = str(child.get('id') or '')
            if sid and cid and sid != cid:
                hidden[sid] = cid
    return hidden


def _display_connections(page):
    """Parti della pagina da mostrare nella palette: una sola per le omonime."""
    if not isinstance(page, dict):
        return []
    hidden = _collapsed_source_map(page)
    out = []
    for conn in page.get('connections') or []:
        if not isinstance(conn, dict) or conn.get('disconnected'):
            continue
        if str(conn.get('id') or '') in hidden:
            continue
        out.append(conn)
    return out


def _bary_for_part(bary_map, part_id, doc_id):
    """Riga Baricentro della parte: prima il partId esatto, poi il documento solo se compatibile."""
    if not isinstance(bary_map, dict):
        return None
    part_id = str(part_id or '').strip()
    if part_id:
        item = bary_map.get('p:' + part_id)
        if item:
            return item
    doc_id = str(doc_id or '').strip()
    if doc_id:
        item = bary_map.get('d:' + doc_id)
        if item:
            item_part = str(item.get('partId') or '').strip()
            if not item_part or not part_id or item_part == part_id:
                return item
    return None


def _baricentro_diagram_link(doc_id, doc_name, prefer_part_id='', prefer_page_id=''):
    """Trova la parte del Diagramma Cascata collegata al documento Fusion.

    Vale solo un collegamento Fusion vero: fusionDocId, oppure fusionName per
    i collegamenti vecchi senza ID. Il solo nome del file della parte non
    basta. Se lo stesso file è collegato a più parti, usa la parte preferita;
    tra due parti omonime di una modifica singola vale la copia di passaggio.
    """
    link = {'partId': '', 'pageId': '', 'partName': '', 'fusionName': ''}
    state = None
    if _bridge and _valid_state(_bridge.get('state')):
        state = _bridge.get('state')
    if not _valid_state(state):
        try:
            row = _fetch_cloud_row()
            state = row.get('state') if isinstance(row, dict) else None
        except Exception:
            state = None
    if not _valid_state(state):
        return link
    doc_id = str(doc_id or '').strip()
    wanted = _norm_part_name(doc_name)
    matches = []
    for page in state.get('pages') or []:
        if not isinstance(page, dict):
            continue
        ctx = _page_link_context(page)
        seen = set()
        for conn in page.get('connections') or []:
            if not isinstance(conn, dict) or conn.get('disconnected'):
                continue
            linked_id = str(conn.get('fusionDocId') or '').strip()
            linked_name = _norm_part_name(conn.get('fusionName'))
            if doc_id:
                # Con l'ID documento non si ripiega sul nome: eviterebbe di
                # distinguere file diversi con lo stesso nome.
                if not linked_id or linked_id != doc_id:
                    continue
            else:
                if not linked_name or linked_name != wanted:
                    continue
            owner = _owner_conn(page, conn, ctx)
            oid = str(owner.get('id') or '')
            if oid in seen:
                continue
            seen.add(oid)
            matches.append({'page': page, 'conn': owner, 'sourceConn': conn})
    preferred = None
    if prefer_part_id:
        wanted_part = str(prefer_part_id)
        for item in matches:
            owner_id = str(item['conn'].get('id') or '')
            src_id = str(item.get('sourceConn', {}).get('id') or '')
            if wanted_part != owner_id and wanted_part != src_id:
                continue
            if prefer_page_id and str(item['page'].get('id') or '') != str(prefer_page_id):
                continue
            preferred = item
            break
    entry = preferred or (matches[0] if matches else None)
    if not entry:
        return link
    conn = entry['conn']
    src_conn = entry.get('sourceConn') or {}
    link['partId'] = str(conn.get('id') or '')
    link['pageId'] = str(entry['page'].get('id') or '')
    link['partName'] = _part_name(conn) or str(doc_name or '').strip()
    link['fusionName'] = str(conn.get('fusionName') or src_conn.get('fusionName') or '').strip()
    return link


def _baricentro_find_machine(doc_id, part_id=''):
    """Cerca una macchina già presente in Baricentro per parte o documento Fusion.

    La parte ha la precedenza: se lo stesso file Fusion è collegato a più parti,
    ognuna aggiorna la propria macchina senza cambiare il collegamento delle altre.
    """
    cfg = _baricentro_settings()
    if not (doc_id or part_id):
        return None

    def query(attribute, value):
        encoded = urllib.parse.quote(json.dumps({'method': 'equal', 'attribute': attribute, 'values': [value]}), safe='')
        path = '/tablesdb/{}/tables/machines/rows?queries%5B%5D={}'.format(
            urllib.parse.quote(cfg['db'], safe=''), encoded)
        res = _baricentro_request('GET', path)
        rows = res.get('rows') if isinstance(res, dict) else []
        return [r for r in (rows or []) if isinstance(r, dict)]

    if part_id:
        rows = query('partId', part_id)
        fusion_rows = [r for r in rows if str(r.get('source') or '') == 'fusion']
        if fusion_rows:
            return fusion_rows[0]
        if rows:
            return rows[0]
    if doc_id:
        rows = query('fusionDocId', doc_id)
        fusion_rows = [r for r in rows if str(r.get('source') or '') == 'fusion']
        # Una riga già legata a un'altra parte non si tocca.
        free = [r for r in fusion_rows
                if not str(r.get('partId') or '').strip()
                or not part_id
                or str(r.get('partId') or '').strip() == str(part_id)]
        if free:
            return free[0]
    return None


def _baricentro_export_active():
    """Esporta il modello attivo in STEP e prepara i dati per l'invio."""
    design = _get_design()
    doc = _active_document()
    info = _document_info(doc)
    doc_name = info.get('name') or _design_name(design) or 'Parte'
    _ensure_dirs()
    export_path = os.path.join(EXPORT_DIR, 'baricentro_{}.step'.format(time.strftime('%Y%m%d_%H%M%S')))
    _log('Esporto STEP per Baricentro: {}'.format(doc_name))
    _export_active_design_step(export_path)
    return {
        'path': export_path,
        'docId': info.get('id') or '',
        'docName': doc_name,
        'pageId': str(_selected_page or ''),
        'partId': str(_selected_part or ''),
    }


def _baricentro_upload_and_record(job):
    """Carica lo STEP su Appwrite e aggiorna o crea la riga in Baricentro.

    Usa solo rete e file: si può chiamare anche da un thread secondario.
    """
    export_path = job.get('path') or ''
    doc_id = str(job.get('docId') or '')
    doc_name = str(job.get('docName') or '') or 'Parte'
    try:
        size = os.path.getsize(export_path)
    except Exception:
        raise RuntimeError('File STEP esportato non trovato.')
    if size > 50000000:
        raise RuntimeError('Lo STEP supera 50 MB (limite Appwrite Free): {:.1f} MB.'.format(size / 1000000.0))
    with io.open(export_path, 'rb') as handle:
        raw = handle.read()
    step_sha = hashlib.sha256(raw).hexdigest()
    cfg = _baricentro_settings()
    link = _baricentro_diagram_link(doc_id, doc_name, str(job.get('partId') or ''), str(job.get('pageId') or ''))
    part_name = link.get('partName') or doc_name
    part_id = link.get('partId') or ''
    page_id = link.get('pageId') or ''
    if not part_id and not job.get('auto') and _bridge and _valid_state(_bridge.get('state')):
        # Solo per l'invio esplicito: se non c'e' ancora un collegamento nel
        # diagramma, usa la parte selezionata (suggerita o scelta). L'invio
        # automatico al salvataggio non collega parti a caso.
        page = _find_page(_bridge.get('state'), job.get('pageId') or _selected_page)
        conn = _find_conn(page, job.get('partId') or _selected_part)
        if conn is not None:
            conn = _owner_conn(page, conn)
            part_name = _part_name(conn) or part_name
            part_id = str(conn.get('id') or '')
            page_id = str(page.get('id') or '') if page else ''
    existing = _baricentro_find_machine(doc_id, part_id)
    stamp_id = uuid.uuid4().hex[:24]
    step_file_id = 'step-' + stamp_id
    # In Baricentro il nome della macchina dipende dal file Fusion.
    machine_name = doc_name or part_name
    step_name = machine_name if re.search(r'\.(step|stp)$', machine_name, re.I) else (machine_name + '.step')
    now = _now_iso()
    if existing:
        row_id = str(existing.get('$id') or '')
        if not row_id:
            raise RuntimeError('Riga Baricentro non valida.')
        _baricentro_upload_step(export_path, step_file_id, step_name)
        meta = _parse_json_object(existing.get('meta'))
        meta.update({
            'id': row_id,
            'name': machine_name,
            'fileName': step_name,
            'fileSize': size,
            'source': 'fusion',
            'fusionDocId': doc_id or meta.get('fusionDocId') or '',
            'fusionName': doc_name,
        })
        if part_id:
            meta['partId'] = part_id
        if page_id:
            meta['pageId'] = page_id
        if part_name:
            meta['diagramPart'] = part_name
        data = {
            'name': machine_name,
            'stepFileId': step_file_id,
            'stepName': step_name,
            'stepSha': step_sha,
            'status': 'update',
            'partId': part_id or existing.get('partId') or '',
            'pageId': page_id or existing.get('pageId') or '',
            'fusionDocId': doc_id or existing.get('fusionDocId') or '',
            'fusionName': doc_name,
            'meta': _json_safe_dumps(meta),
            'updatedAt': now,
        }
        path = '/tablesdb/{}/tables/machines/rows/{}'.format(
            urllib.parse.quote(cfg['db'], safe=''),
            urllib.parse.quote(row_id, safe=''),
        )
        try:
            _baricentro_request('PATCH', path, {'data': data})
        except Exception:
            _baricentro_delete_file(step_file_id)
            raise
        old_step = str(existing.get('stepFileId') or '')
        if old_step and old_step != step_file_id:
            _baricentro_delete_file(old_step)
        final_name = machine_name or part_name
        _settings['baricentro_last_sent'] = now
        _settings['baricentro_last_name'] = final_name
        _remember_baricentro_part(row_id, data.get('partId') or '', data.get('fusionDocId') or '', final_name)
        _save_settings()
        _log('STEP aggiornato in Baricentro: {} ({} KB)'.format(final_name, max(1, int(round(size / 1024.0)))))
        return {'name': final_name, 'size': size, 'rowId': row_id, 'updated': True}
    row_id = 'fusion-' + stamp_id
    _baricentro_upload_step(export_path, step_file_id, step_name)
    notes = 'Importata da Fusion 360'
    if part_name and part_name != machine_name:
        notes += ' · parte del diagramma: ' + part_name
    meta = {
        'id': row_id,
        'name': machine_name,
        'fileName': step_name,
        'fileSize': size,
        'source': 'fusion',
        'category': 'stem',
        'hidden': False,
        'notes': notes,
        'partId': part_id,
        'pageId': page_id,
        'diagramPart': part_name,
        'fusionDocId': doc_id,
        'fusionName': doc_name,
        'stem': {},
        'aero': None,
        'assignments': {}
    }
    data = {
        'key': row_id,
        'name': machine_name,
        'source': 'fusion',
        'status': 'inbox',
        'partId': part_id,
        'pageId': page_id,
        'stepFileId': step_file_id,
        'stepName': step_name,
        'stepSha': step_sha,
        'fusionDocId': doc_id,
        'fusionName': doc_name,
        'meta': _json_safe_dumps(meta),
        'createdAt': now,
        'updatedAt': now,
    }
    path = '/tablesdb/{}/tables/machines/rows'.format(urllib.parse.quote(cfg['db'], safe=''))
    try:
        _baricentro_request('POST', path, {'rowId': row_id, 'data': data})
    except Exception:
        _baricentro_delete_file(step_file_id)
        raise
    _settings['baricentro_last_sent'] = now
    _settings['baricentro_last_name'] = machine_name
    _remember_baricentro_part(row_id, part_id, doc_id, machine_name)
    _save_settings()
    _log('STEP inviato a Baricentro: {} ({} KB)'.format(machine_name, max(1, int(round(size / 1024.0)))))
    return {'name': machine_name, 'size': size, 'rowId': row_id, 'updated': False}


def _baricentro_send_step():
    """Esporta il modello attivo e lo invia subito a Baricentro."""
    if not _baricentro_ready():
        raise RuntimeError('Password Baricentro mancante: inseriscila nella scheda Baricentro.')
    job = _baricentro_export_active()
    try:
        return _baricentro_upload_and_record(job)
    finally:
        try:
            if os.path.isfile(job.get('path') or ''):
                os.remove(job['path'])
        except Exception:
            pass


# --------------------------------------------------------------------------
# Stato del diagramma
# --------------------------------------------------------------------------

def _valid_state(state):
    if not isinstance(state, dict):
        return False
    pages = state.get('pages')
    if not isinstance(pages, list) or not pages:
        return False
    for page in pages:
        if not isinstance(page, dict):
            return False
        if not isinstance(page.get('phases'), list) or not isinstance(page.get('connections'), list):
            return False
    return True


def _global_names(state):
    names = state.get('tableParamNames') if isinstance(state, dict) else None
    out = []
    for index in range(5):
        value = ''
        if isinstance(names, list) and index < len(names) and names[index] is not None:
            value = str(names[index]).strip()
        out.append(value or DEFAULT_NAMES[index])
    return out


def _find_page(state, page_id):
    pages = (state or {}).get('pages') or []
    for page in pages:
        if page.get('id') == page_id:
            return page
    return pages[0] if pages else None


def _find_conn(page, part_id):
    if not page:
        return None
    for conn in page.get('connections') or []:
        if conn.get('id') == part_id:
            return conn
    return None


def _box_index(page):
    index = {}
    for phase in (page or {}).get('phases') or []:
        for level in phase.get('levels') or []:
            for box in level.get('boxes') or []:
                index[box.get('id')] = {
                    'box': box,
                    'phase': phase,
                    'level': level
                }
    return index


def _conn_values(conn, names):
    values = []
    table = conn.get('tableValues') if isinstance(conn, dict) else None
    for index in range(5):
        item = table[index] if isinstance(table, list) and index < len(table) else None
        values.append(str(item.get('value', '')) if isinstance(item, dict) else '')
    return values


def _part_name(conn):
    """Nome visibile della parte: quello scelto a mano, quello bloccato o l'automatico."""
    if not isinstance(conn, dict):
        return ''
    if conn.get('fileManual') is True:
        name = str(conn.get('manualFile') or '').strip()
        if name:
            return name
    if conn.get('fileLocked') is True:
        name = str(conn.get('lockedFile') or '').strip()
        if name:
            return name
    return str(conn.get('file') or '').strip()


def _parse_json_object(value):
    if isinstance(value, dict):
        return value
    text = str(value or '').strip()
    if not text:
        return {}
    try:
        data = json.loads(text)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _part_summary(page, conn, index, baricentro_map=None):
    target = index.get(conn.get('targetBoxId')) or {}
    source = index.get(conn.get('srcBoxId')) or {}
    target_box = target.get('box') or {}
    source_box = source.get('box') or {}
    target_phase = target.get('phase') or {}
    target_level = target.get('level') or {}
    bary = _bary_for_part(baricentro_map, conn.get('id'), conn.get('fusionDocId')) or {}
    return {
        'id': conn.get('id'),
        'file': _part_name(conn),
        'title': target_box.get('title') or 'Parte',
        'source': source_box.get('title') or '',
        'phase': target_phase.get('name') or '',
        'zone': target_level.get('name') or '',
        'priority': 'FAIL' if conn.get('failed') else str(conn.get('priority') or 'p1').upper(),
        'failed': bool(conn.get('failed')),
        'score': conn.get('score', 0),
        'notes': conn.get('notes') or '',
        'disconnected': bool(conn.get('disconnected')),
        'fusionName': str(conn.get('fusionName') or ''),
        'fusionNameMismatch': bool(str(conn.get('fusionName') or '').strip() and _part_name(conn) and _norm_part_name(_part_name(conn)) != _norm_part_name(conn.get('fusionName'))),
        'fusionDocId': str(conn.get('fusionDocId') or ''),
        'fusionUpdatedAt': str(conn.get('fusionUpdatedAt') or ''),
        'fusionLinked': bool(conn.get('fusionDocId') or conn.get('fusionName') or conn.get('fusionData')),
        'baricentroLinked': bool(bary),
        'baricentroName': str((bary or {}).get('name') or ''),
        'fusionData': _parse_json_object(conn.get('fusionData'))
    }


def _ensure_selection():
    global _selected_page, _selected_part
    state = _bridge.get('state') if _bridge else None
    if not _valid_state(state):
        _selected_page = None
        _selected_part = None
        return
    pages = state.get('pages') or []
    page_ids = [page.get('id') for page in pages]
    if _selected_page not in page_ids:
        saved = _settings.get('last_page_id')
        _selected_page = saved if saved in page_ids else page_ids[0]
    page = _find_page(state, _selected_page)
    hidden_sources = _collapsed_source_map(page)
    if _selected_part and str(_selected_part) in hidden_sources:
        _selected_part = hidden_sources[str(_selected_part)]
    connections = _display_connections(page)
    # Nel selettore compaiono solo le parti con un nome: quelle senza nome non si scelgono.
    named = [c for c in connections if _part_name(c)]
    part_ids = [c.get('id') for c in named]
    if _selected_part not in part_ids:
        saved = _settings.get('last_part_id')
        if saved in part_ids:
            _selected_part = saved
        elif _follow_empty_key:
            # File Fusion attivo senza collegamento e senza parte con lo stesso nome:
            # nessuna parte selezionata, cosi' non resta il file precedente.
            _selected_part = None
        else:
            _selected_part = part_ids[0] if part_ids else None
    if _selected_page != _settings.get('last_page_id'):
        _settings['last_page_id'] = _selected_page or ''
        _save_settings()
    if _selected_part != _settings.get('last_part_id'):
        _settings['last_part_id'] = _selected_part or ''
        _save_settings()


def _variant_key(page_id, part_id):
    return '{}/{}'.format(page_id or '', part_id or '')


def _variant_path():
    if not _selected_page or not _selected_part:
        return ''
    return _settings.get('variant_files', {}).get(_variant_key(_selected_page, _selected_part), '')


# --------------------------------------------------------------------------
# Ponte: caricamento, cache, scrittura
# --------------------------------------------------------------------------

def _load_payload(payload, source, path=''):
    global _bridge, _selected_page, _selected_part
    if not isinstance(payload, dict):
        raise RuntimeError('File JSON non valido.')
    if isinstance(payload.get('state'), dict):
        state = payload.get('state')
        envelope = payload
    elif payload.get('pages'):
        state = payload
        envelope = None
    else:
        raise RuntimeError('Il file non contiene un diagramma (manca "state" o "pages").')
    if not _valid_state(state):
        raise RuntimeError('Il diagramma non e\' valido: servono almeno una pagina con fasi e strade.')

    supabase = payload.get('supabase') if isinstance(payload.get('supabase'), dict) else {}
    diagram_id = payload.get('diagramId') or _settings.get('diagram_id') or DEFAULT_DIAGRAM_ID

    _bridge = {
        'format': 'cascade-fusion-bridge',
        'version': payload.get('version') or 1,
        'diagramId': diagram_id,
        'supabase': {
            'url': (supabase.get('url') or '').strip(),
            'anonKey': (supabase.get('anonKey') or supabase.get('key') or '').strip()
        },
        'state': state,
        'updatedAt': payload.get('updatedAt') or payload.get('exportedAt') or '',
        'source': source,
        'path': path or '',
        'envelope': envelope,
        'name': payload.get('name') or _page_name(state)
    }

    # Un file ponte contiene le coordinate del progetto da cui e' stato
    # esportato: usale quando si carica un file o si aggiorna dal cloud.
    use_payload_cloud = source in ('file', 'cloud')
    if _bridge['supabase']['url'] and (use_payload_cloud or not _settings.get('supabase_url')):
        _settings['supabase_url'] = _bridge['supabase']['url']
    if _bridge['supabase']['anonKey'] and (use_payload_cloud or not _settings.get('supabase_key')):
        _settings['supabase_key'] = _bridge['supabase']['anonKey']
    incoming_id = str(payload.get('diagramId') or '').strip()
    if incoming_id and (not _settings.get('diagram_id') or _settings.get('diagram_id') == DEFAULT_DIAGRAM_ID):
        _settings['diagram_id'] = incoming_id
    _save_settings()

    _selected_page = None
    _selected_part = None
    _ensure_selection()
    _save_cache()
    if _settings.get('auto_rename'):
        try:
            renamed = _auto_rename_fusion()
            if renamed:
                _log('Rinominati in Fusion: {}'.format(', '.join(renamed)))
        except Exception:
            _log('Rinomina automatica non eseguita: {}'.format(traceback.format_exc()), 'warn')
    try:
        _auto_sync_fusion()
    except Exception:
        _log('Sincronizzazione Fusion automatica non eseguita: {}'.format(traceback.format_exc()), 'warn')
    try:
        _follow_active_document(force=False)
    except Exception:
        _log('Selezione file attivo non eseguita: {}'.format(traceback.format_exc()), 'warn')


def _page_name(state):
    pages = (state or {}).get('pages') or []
    if pages and isinstance(pages[0], dict):
        return pages[0].get('name') or 'Diagramma Cascata'
    return 'Diagramma Cascata'


def _save_cache():
    if not _bridge:
        return
    try:
        _write_json_file(CACHE_FILE, {
            'format': 'cascade-fusion-bridge',
            'version': _bridge.get('version') or 1,
            'app': 'Diagramma Cascata',
            'diagramId': _bridge.get('diagramId'),
            'supabase': _bridge.get('supabase'),
            'state': _bridge.get('state'),
            'updatedAt': _bridge.get('updatedAt'),
            'savedAt': _now_iso()
        })
    except Exception:
        _log('Cache non salvata: {}'.format(traceback.format_exc()), 'warn')


def _read_cache():
    try:
        if os.path.isfile(CACHE_FILE):
            return _read_json_file(CACHE_FILE)
    except Exception:
        pass
    return None


def _write_bridge_file():
    if not _bridge or not _bridge.get('path'):
        return
    path = _bridge['path']
    envelope = _bridge.get('envelope')
    if isinstance(envelope, dict) and isinstance(envelope.get('state'), dict):
        envelope['state'] = _bridge.get('state')
        envelope['diagramId'] = _bridge.get('diagramId')
        envelope['version'] = _bridge.get('version') or 1
        envelope['exportedAt'] = envelope.get('exportedAt') or _now_iso()
        if _bridge.get('supabase'):
            envelope['supabase'] = _bridge.get('supabase')
        _write_json_file(path, envelope)
    else:
        _write_json_file(path, _bridge.get('state'))


def _sync_meta(state):
    meta = state.get('__sync')
    if not isinstance(meta, dict):
        meta = {'v': 1, 'clocks': {}, 'tombs': {}}
        state['__sync'] = meta
    if not isinstance(meta.get('clocks'), dict):
        meta['clocks'] = {}
    if not isinstance(meta.get('tombs'), dict):
        meta['tombs'] = {}
    if not meta.get('v'):
        meta['v'] = 1
    return meta


def _bump(state, path):
    meta = _sync_meta(state)
    meta['clocks'][path] = _next_stamp()


def _apply_changes(state, page_id, part_id, names, values):
    """Applica rinomine globali e valori della parte selezionata allo stato.

    Ritorna (numero modifiche, parte_trovata).
    """
    changed = 0
    page = _find_page(state, page_id)
    conn = _find_conn(page, part_id)
    part_found = conn is not None
    current_names = _global_names(state)

    clean_names = {}
    for key, value in (names or {}).items():
        try:
            index = int(key)
        except Exception:
            continue
        if 0 <= index < 5:
            text = str(value if value is not None else '').strip()
            if text:
                clean_names[index] = text

    if clean_names:
        new_names = list(current_names)
        name_changed = False
        for index, value in clean_names.items():
            if new_names[index] != value:
                new_names[index] = value
                name_changed = True
        if name_changed:
            state['tableParamNames'] = new_names
            _bump(state, 'tableParamNames')
            changed += 1
            for pg in state.get('pages') or []:
                for connection in pg.get('connections') or []:
                    table = connection.get('tableValues')
                    if not isinstance(table, list):
                        table = []
                        connection['tableValues'] = table
                    for index in range(5):
                        while len(table) <= index:
                            filler = new_names[len(table)] if len(table) < 5 else ''
                            table.append({'name': filler, 'value': ''})
                        item = table[index]
                        if not isinstance(item, dict):
                            item = {'name': new_names[index], 'value': ''}
                            table[index] = item
                        if item.get('name') != new_names[index]:
                            item['name'] = new_names[index]
                            _bump(state, 'pages/{}/connections/{}/tableValues'.format(
                                pg.get('id'), connection.get('id')))

    # Dopo una rinomina i nomi correnti sono quelli nuovi: non ripristinare
    # i vecchi nomi sulla parte selezionata.
    effective_names = _global_names(state)
    if conn is not None and values:
        table = conn.get('tableValues')
        if not isinstance(table, list):
            table = []
            conn['tableValues'] = table
        part_changed = False
        for index in range(5):
            while len(table) <= index:
                filler = effective_names[len(table)] if len(table) < 5 else ''
                table.append({'name': filler, 'value': ''})
            item = table[index]
            if not isinstance(item, dict):
                item = {'name': effective_names[index], 'value': ''}
                table[index] = item
            if item.get('name') != effective_names[index]:
                item['name'] = effective_names[index]
                part_changed = True
        for key, value in values.items():
            try:
                index = int(key)
            except Exception:
                continue
            if 0 <= index < 5:
                text = str(value if value is not None else '')
                if table[index].get('value') != text:
                    table[index]['value'] = text
                    part_changed = True
        if part_changed:
            _bump(state, 'pages/{}/connections/{}/tableValues'.format(
                page.get('id'), conn.get('id')))
            changed += 1

    return changed, part_found


def _push_updates(names, values):
    """Scrive rinomine/valori nella sorgente attiva (cloud, file o cache)."""
    if not _bridge or not _valid_state(_bridge.get('state')):
        raise RuntimeError('Nessun diagramma caricato. Carica un file ponte o collegati al cloud.')
    source = _bridge.get('source')
    if source == 'cloud' and _cloud_ready():
        last_error = None
        for _attempt in range(3):
            row = _fetch_cloud_row()
            state = _deep_copy(row.get('state'))
            if not _valid_state(state):
                raise RuntimeError('Il diagramma cloud non e\' valido.')
            changed, part_found = _apply_changes(state, _selected_page, _selected_part, names, values)
            if changed == 0:
                _bridge['state'] = state
                _bridge['updatedAt'] = row.get('updated_at') or _now_iso()
                _save_cache()
                return {'changed': 0, 'source': 'cloud', 'partFound': part_found}
            updated = _patch_cloud_row(state, row.get('updated_at'), _page_name(state))
            if updated is None:
                last_error = 'conflitto di sincronizzazione'
                continue
            _bridge['state'] = state
            _bridge['updatedAt'] = updated.get('updated_at') or _now_iso()
            _bridge['source'] = 'cloud'
            _save_cache()
            _ensure_selection()
            return {'changed': changed, 'source': 'cloud', 'partFound': part_found}
        raise RuntimeError('Impossibile salvare sul cloud ({}). Riprova.'.format(last_error or 'errore sconosciuto'))

    state = _deep_copy(_bridge.get('state'))
    changed, part_found = _apply_changes(state, _selected_page, _selected_part, names, values)
    _bridge['state'] = state
    _bridge['updatedAt'] = _now_iso()
    if _bridge.get('path'):
        _write_bridge_file()
        source = 'file'
    else:
        source = 'cache'
    _save_cache()
    _ensure_selection()
    return {'changed': changed, 'source': source, 'partFound': part_found}


# --------------------------------------------------------------------------
# Fusion: parametri
# --------------------------------------------------------------------------

def _get_design(required=True):
    if not _app:
        raise RuntimeError('Fusion non disponibile.')
    design = adsk.fusion.Design.cast(_app.activeProduct)
    if not design and required:
        raise RuntimeError('Apri un modello Fusion (Design) prima di sincronizzare i parametri.')
    return design


def _sanitize_name(raw, fallback):
    text = str(raw if raw is not None else '').strip()
    text = re.sub(r'[^0-9A-Za-z_]', '_', text)
    text = re.sub(r'_+', '_', text).strip('_')
    if not text:
        text = fallback
    if not text:
        text = 'Parametro'
    if text[0].isdigit():
        text = 'P_' + text
    return text[:120]


def _all_parameter_names(design):
    names = set()
    try:
        params = design.allParameters
        for index in range(params.count):
            try:
                names.add(params.item(index).name)
            except Exception:
                pass
    except Exception:
        pass
    return names


def _param_token(param):
    try:
        return str(param.entityToken or '')
    except Exception:
        return ''


def _read_mapping(design):
    result = {}
    try:
        attr = design.rootComponent.attributes.itemByName(SYNC_GROUP, SYNC_ATTR)
        if not attr:
            return result
        data = json.loads(attr.value)
        slots = data.get('slots') if isinstance(data, dict) else data
        if not isinstance(slots, list):
            return result
        for item in slots:
            if not isinstance(item, dict):
                continue
            try:
                slot = int(item.get('slot'))
            except Exception:
                continue
            if 0 <= slot < 5:
                result[slot] = {
                    'diagram': str(item.get('diagram') or ''),
                    'fusion': str(item.get('fusion') or ''),
                    'token': str(item.get('token') or '')
                }
    except Exception:
        pass
    return result


def _write_mapping(design, entries):
    try:
        payload = {
            'version': 1,
            'updatedAt': _now_iso(),
            'slots': [{
                'slot': entry.get('slot'),
                'diagram': entry.get('diagram') or '',
                'fusion': entry.get('fusion') or '',
                'token': entry.get('token') or ''
            } for entry in entries]
        }
        text_value = json.dumps(payload, ensure_ascii=False)
        attributes = design.rootComponent.attributes
        attr = attributes.itemByName(SYNC_GROUP, SYNC_ATTR)
        if attr:
            attr.value = text_value
        else:
            attributes.add(SYNC_GROUP, SYNC_ATTR, text_value)
    except Exception:
        _log('Mappa parametri non salvata nel modello: {}'.format(traceback.format_exc()), 'warn')


def _find_param(design, mapping, slot, name):
    """Trova il parametro di uno slot: prima per token, poi per nome."""
    info = mapping.get(slot) or {}
    token = info.get('token') or ''
    if token:
        try:
            user_params = design.userParameters
            for index in range(user_params.count):
                candidate = user_params.item(index)
                if _param_token(candidate) == token:
                    return candidate
        except Exception:
            pass
    mapped = info.get('fusion') or ''
    for candidate_name in (mapped, _sanitize_name(name, 'Parametro_' + chr(65 + slot))):
        if not candidate_name:
            continue
        try:
            param = design.userParameters.itemByName(candidate_name)
            if param is not None:
                return param
        except Exception:
            pass
    return None


def _resolve_slots(design, names, mapping):
    """Trova/decide il nome Fusion di ogni slot, evitando duplicati."""
    all_names = _all_parameter_names(design)
    claimed = set()
    entries = []
    for slot in range(5):
        raw = names[slot] if slot < len(names) else DEFAULT_NAMES[slot]
        base = _sanitize_name(raw, 'Parametro_' + chr(65 + slot))
        info = mapping.get(slot) or {}
        mapped = info.get('fusion') or ''
        token = info.get('token') or ''
        param = _find_param(design, mapping, slot, raw)
        if param is not None and param.name in claimed:
            param = None
        current_name = param.name if param else None
        target = base
        if target != current_name:
            while target in all_names or target in claimed:
                match = re.match(r'^(.*)_([0-9]+)$', target)
                if match and match.group(1) == base:
                    target = '{}_{}'.format(base, int(match.group(2)) + 1)
                else:
                    target = base + '_2'
        all_names.add(target)
        claimed.add(target)
        entries.append({
            'slot': slot,
            'diagram': str(raw or '').strip() or DEFAULT_NAMES[slot],
            'fusion': target,
            'mapped_fusion': mapped,
            'token': _param_token(param) if param else token,
            'param': param
        })
    return entries


def _expression_for(text, unit):
    value = str(text if text is not None else '').strip().replace(',', '.')
    if not value:
        return ''
    try:
        float(value)
        return (value + ' ' + unit).strip() if unit else value
    except ValueError:
        return value


def _param_value_text(param):
    expression = ''
    try:
        expression = str(param.expression or '').strip()
    except Exception:
        expression = ''
    try:
        number = float(expression.replace(',', '.'))
        return _format_number(number)
    except Exception:
        pass
    try:
        raw = float(param.value)
    except Exception:
        return expression
    unit = str(param.unit or '').strip().lower()
    try:
        if unit == 'mm':
            return _format_number(raw * 10.0)
        if unit == 'cm':
            return _format_number(raw)
        if unit == 'm':
            return _format_number(raw / 100.0)
        if unit == 'in':
            return _format_number(raw / 2.54)
        if unit == 'ft':
            return _format_number(raw / 30.48)
        if unit == 'deg':
            return _format_number(raw * 180.0 / math.pi)
        if unit == 'rad':
            return _format_number(raw)
        return _format_number(raw)
    except Exception:
        return expression


def _format_number(value):
    text = '{:.6f}'.format(float(value)).rstrip('0').rstrip('.')
    return text if text else '0'


def _apply_fusion_slots(slots):
    """Crea/rinomina/aggiorna i parametri Fusion per gli slot ricevuti."""
    design = _get_design()
    unit = str(_settings.get('unit') or 'mm')
    base_names = _global_names(_bridge.get('state')) if _bridge else list(DEFAULT_NAMES)
    names = list(base_names)
    values = {}
    for item in slots or []:
        try:
            slot = int(item.get('slot'))
        except Exception:
            continue
        if not 0 <= slot < 5:
            continue
        name = str(item.get('name') if item.get('name') is not None else '').strip()
        if name:
            names[slot] = name
        values[slot] = str(item.get('value') if item.get('value') is not None else '')

    mapping = _read_mapping(design)
    entries = _resolve_slots(design, names, mapping)
    actions = {}
    errors = {}
    for entry in entries:
        actions[entry['slot']] = []
        errors[entry['slot']] = []
    renamed = []
    zero = _expression_for('0', unit) or '0'

    # 1) crea prima tutti i parametri mancanti: cosi' le formule possono
    #    riferirsi anche a parametri di slot successivi.
    for entry in entries:
        if entry['param'] is None:
            try:
                entry['param'] = design.userParameters.add(
                    entry['fusion'],
                    adsk.core.ValueInput.createByString(zero),
                    unit,
                    'Cascade Bridge'
                )
                actions[entry['slot']].append('creato')
            except Exception as exc:
                errors[entry['slot']].append('creazione: {}'.format(exc))

    # 2) rinomina: Fusion aggiorna tutte le espressioni che usano il nome.
    for entry in entries:
        param = entry['param']
        if param is None:
            continue
        if param.name != entry['fusion']:
            previous = param.name
            try:
                param.name = entry['fusion']
            except Exception as exc:
                errors[entry['slot']].append('rinomina: {}'.format(exc))
            if param.name == entry['fusion']:
                actions[entry['slot']].append('rinominato')
                if previous != param.name:
                    renamed.append('{} -> {}'.format(previous, param.name))
            else:
                errors[entry['slot']].append('rinomina non applicata (nome gia\' usato?)')
        entry['fusion'] = param.name
        entry['token'] = _param_token(param)

    # 3) valori per la variante selezionata.
    for entry in entries:
        param = entry['param']
        if param is None:
            continue
        value_text = values.get(entry['slot'], '')
        if not str(value_text).strip():
            continue
        expression = _expression_for(value_text, unit)
        if not expression:
            continue
        try:
            param.expression = expression
            actions[entry['slot']].append('valore')
        except Exception as exc:
            errors[entry['slot']].append('valore "{}": {}'.format(value_text, exc))

    _write_mapping(design, entries)
    results = []
    for entry in entries:
        slot = entry['slot']
        param = entry['param']
        action = ' + '.join(actions[slot]) if actions[slot] else 'invariato'
        if param is None and errors[slot]:
            action = 'errore'
        results.append({
            'slot': slot,
            'diagramName': entry['diagram'],
            'fusionName': param.name if param is not None else entry['fusion'],
            'action': action,
            'error': '; '.join(errors[slot])
        })
    return {
        'results': results,
        'renamed': renamed,
        'designName': _design_name(design),
        'parameterCount': design.userParameters.count
    }


def _auto_rename_fusion():
    """Rinomina in Fusion i parametri gia' presenti, senza crearne di nuovi."""
    if not _bridge or not _valid_state(_bridge.get('state')):
        return []
    design = _get_design(required=False)
    if not design:
        return []
    names = _global_names(_bridge.get('state'))
    mapping = _read_mapping(design)
    entries = _resolve_slots(design, names, mapping)
    renamed = []
    for entry in entries:
        param = entry['param']
        if param is None:
            continue
        if param.name != entry['fusion']:
            previous = param.name
            try:
                param.name = entry['fusion']
            except Exception as exc:
                _log('Rinomina {} non riuscita: {}'.format(previous, exc), 'warn')
            if param.name == entry['fusion'] and previous != param.name:
                renamed.append('{} -> {}'.format(previous, param.name))
        entry['fusion'] = param.name
    _write_mapping(design, entries)
    return renamed


def _read_fusion_slots():
    design = _get_design()
    base_names = _global_names(_bridge.get('state')) if _bridge else list(DEFAULT_NAMES)
    mapping = _read_mapping(design)
    entries = _resolve_slots(design, base_names, mapping)
    slots = []
    renamed_slots = {}
    for entry in entries:
        param = entry['param']
        slot = entry['slot']
        diagram_name = entry['diagram']
        if param is not None:
            entry['fusion'] = param.name
            mapped_name = entry.get('mapped_fusion') or ''
            if mapped_name and param.name != mapped_name:
                diagram_name = param.name
                renamed_slots[slot] = diagram_name
            slots.append({
                'slot': slot,
                'diagramName': diagram_name,
                'fusionName': param.name,
                'value': _param_value_text(param),
                'exists': True,
                'unit': param.unit or ''
            })
        else:
            slots.append({
                'slot': slot,
                'diagramName': diagram_name,
                'fusionName': entry['fusion'],
                'value': '',
                'exists': False,
                'unit': ''
            })
    _write_mapping(design, entries)
    return {
        'slots': slots,
        'renamed': renamed_slots,
        'designName': _design_name(design)
    }


def _design_name(design):
    try:
        if _app and _app.activeDocument:
            return _app.activeDocument.name
    except Exception:
        pass
    try:
        return design.parentDocument.name
    except Exception:
        return 'Design attivo'


# --------------------------------------------------------------------------
# File delle varianti
# --------------------------------------------------------------------------

def _open_path(path):
    path = str(path or '')
    if not path or not os.path.exists(path):
        raise RuntimeError('Percorso non trovato: {}'.format(path))
    if sys.platform.startswith('win'):
        os.startfile(path)
    elif sys.platform == 'darwin':
        subprocess.Popen(['open', path])
    else:
        subprocess.Popen(['xdg-open', path])


def _pick_file(title, filter_text):
    dialog = _ui.createFileDialog()
    dialog.title = title
    if filter_text:
        dialog.filter = filter_text
    dialog.isMultiSelectEnabled = False
    if dialog.showOpen() != adsk.core.DialogResults.DialogOK:
        return ''
    return dialog.filename


def _pick_folder(title):
    try:
        dialog = _ui.createFolderDialog()
        dialog.title = title
        if dialog.showDialog() != adsk.core.DialogResults.DialogOK:
            return ''
        return dialog.folder
    except Exception:
        raise RuntimeError('Selettore cartelle non disponibile: scrivi il percorso a mano nelle impostazioni.')


def _insert_variant_file(path):
    design = _get_design()
    root = design.rootComponent
    manager = _app.importManager
    extension = os.path.splitext(path)[1].lower()
    options = None
    if extension in ('.step', '.stp'):
        options = manager.createSTEPImportOptions(path)
    elif extension in ('.iges', '.igs'):
        options = manager.createIGESImportOptions(path)
    elif extension == '.sat':
        options = manager.createSATImportOptions(path)
    elif extension == '.smt':
        options = manager.createSMTImportOptions(path)
    elif extension == '.f3d':
        options = manager.createFusionArchiveImportOptions(path)
    elif extension == '.dxf':
        options = manager.createDXF2DImportOptions(path, root.xZConstructionPlane)
    if options is None:
        raise RuntimeError('Formato non supportato. Usa STEP, IGES, SAT, SMT, F3D o DXF.')
    try:
        options.isViewFit = True
    except Exception:
        pass
    manager.importToTarget(options, root)


def _export_variants_csv():
    state = _bridge.get('state') if _bridge else None
    if not _valid_state(state):
        raise RuntimeError('Nessun diagramma caricato.')
    page = _find_page(state, _selected_page)
    if not page:
        raise RuntimeError('Pagina non trovata.')
    index = _box_index(page)
    names = _global_names(state)
    filename = 'varianti_{}_{}.csv'.format(
        re.sub(r'[^0-9A-Za-z]+', '_', page.get('name') or 'diagramma').strip('_') or 'diagramma',
        time.strftime('%Y%m%d_%H%M'))
    path = os.path.join(EXPORT_DIR, filename)
    with io.open(path, 'w', encoding='utf-8-sig', newline='') as handle:
        writer = csv.writer(handle, delimiter=';')
        header = ['Pagina', 'Fase', 'Zona', 'Modifica', 'File variante', 'Priorita', 'Punteggio', 'Note']
        header += ['{} (nome)'.format(name) for name in names]
        header += ['{} (valore)'.format(name) for name in names]
        writer.writerow(header)
        for conn in page.get('connections') or []:
            summary = _part_summary(page, conn, index)
            values = _conn_values(conn, names)
            writer.writerow([
                page.get('name') or '',
                summary['phase'],
                summary['zone'],
                summary['title'],
                summary['file'],
                summary['priority'],
                summary['score'],
                summary['notes']
            ] + names + values)
    return path


# --------------------------------------------------------------------------
# Fusion 360: nomi sincronizzati e dati del modello
# --------------------------------------------------------------------------

def _clean_doc_name(name):
    text = str(name or '').strip()
    text = re.sub(r'\.f3d$', '', text, flags=re.I)
    text = re.sub(r'\s+v\d+$', '', text, flags=re.I)
    return text.strip()


def _active_document():
    try:
        return _app.activeDocument if _app else None
    except Exception:
        return None


def _document_info(doc):
    info = {'name': '', 'id': ''}
    if not doc:
        return info
    try:
        info['name'] = _clean_doc_name(doc.name)
    except Exception:
        pass
    try:
        data_file = doc.dataFile
        if data_file is not None:
            info['id'] = str(data_file.id or '')
            if not info['name']:
                info['name'] = _clean_doc_name(data_file.name)
    except Exception:
        pass
    return info


def _rename_document_inner(doc, new_name):
    """Rinomina il documento Fusion (file). Ritorna il nome precedente se cambiato."""
    new_name = _clean_doc_name(new_name)
    if not doc or not new_name:
        return ''
    current = _clean_doc_name(doc.name)
    if current == new_name:
        return ''
    errors = []
    done = False
    data_file = None
    try:
        data_file = doc.dataFile
    except Exception:
        data_file = None
    if data_file is not None:
        try:
            data_file.name = new_name
            done = True
        except Exception as exc:
            errors.append(str(exc))
    if not done or _clean_doc_name(doc.name) != new_name:
        try:
            doc.name = new_name
            if _clean_doc_name(doc.name) == new_name:
                done = True
        except Exception as exc:
            errors.append(str(exc))
    if not done:
        raise RuntimeError('; '.join(errors) or 'rinomina non supportata dal documento')
    return current


_auto_save_busy = False
_auto_send_recent = {}


def _rename_document(doc, new_name):
    """Rinomina il documento senza innescare l'invio automatico dello STEP."""
    global _auto_save_busy
    previous = _auto_save_busy
    _auto_save_busy = True
    try:
        return _rename_document_inner(doc, new_name)
    finally:
        _auto_save_busy = previous


def _finite_number(value, digits=None):
    """Numero finito (niente NaN/Infinity: il cloud rifiuta il JSON non valido)."""
    try:
        number = float(value)
    except Exception:
        return None
    if number != number or number in (float('inf'), float('-inf')):
        return None
    if digits is not None:
        number = round(number, digits)
    return number


def _json_safe_dumps(value):
    """json.dumps senza NaN/Infinity, che il database rifiuterebbe."""
    def clean(item):
        if isinstance(item, float):
            return item if item == item and item not in (float('inf'), float('-inf')) else None
        if isinstance(item, dict):
            return {key: clean(val) for key, val in item.items()}
        if isinstance(item, list):
            return [clean(val) for val in item]
        return item
    return json.dumps(clean(value), ensure_ascii=False, allow_nan=False)


def _extract_fusion_data(design=None):
    """Legge dal modello Fusion i dati utili da salvare sulla parte del diagramma."""
    data = {}
    if design is None:
        try:
            design = _get_design(required=False)
        except Exception:
            design = None
    if not design:
        return data
    doc = _active_document()
    info = _document_info(doc)
    data['document'] = info.get('name') or ''
    data['updatedAt'] = _now_iso()
    try:
        units = design.unitsManager
        data['units'] = str(units.defaultLengthUnits or '') if units else ''
    except Exception:
        data['units'] = ''

    parameters = []
    try:
        user_params = design.userParameters
        for i in range(user_params.count):
            p = user_params.item(i)
            parameters.append({
                'name': str(p.name or ''),
                'value': _param_value_text(p),
                'unit': str(p.unit or ''),
                'expression': str(p.expression or '')
            })
    except Exception:
        pass
    data['parameters'] = parameters
    try:
        data['allParameters'] = int(design.allParameters.count)
    except Exception:
        pass

    root = None
    try:
        root = design.rootComponent
    except Exception:
        root = None
    stats = {'bodies': 0, 'volume': 0.0, 'mass': 0.0, 'area': 0.0}
    materials = []
    seen_materials = set()

    def scan_component(comp):
        if comp is None:
            return
        try:
            bodies_coll = comp.bRepBodies
            count = int(bodies_coll.count)
        except Exception:
            return
        for j in range(count):
            stats['bodies'] += 1
            try:
                body = bodies_coll.item(j)
            except Exception:
                continue
            try:
                volume_value = _finite_number(body.volume)
                if volume_value is not None:
                    stats['volume'] += volume_value
            except Exception:
                pass
            try:
                props = body.physicalProperties
                if props is not None:
                    mass_value = _finite_number(props.mass)
                    if mass_value is not None:
                        stats['mass'] += mass_value
                    area_value = _finite_number(props.area)
                    if area_value is not None:
                        stats['area'] += area_value
            except Exception:
                pass
            try:
                material = body.material
                if material is not None and material.name and material.name not in seen_materials:
                    seen_materials.add(material.name)
                    materials.append(str(material.name))
            except Exception:
                pass

    occurrences = 0
    if root is not None:
        scan_component(root)
        try:
            occs = root.allOccurrences
            occurrences = int(occs.count)
            for i in range(occurrences):
                try:
                    occ = occs.item(i)
                    scan_component(occ.component)
                except Exception:
                    continue
        except Exception:
            pass
        try:
            data['componentName'] = str(root.name or '')
        except Exception:
            pass

    data['bodies'] = stats['bodies']
    data['components'] = occurrences + 1
    if stats['bodies'] > 0:
        volume_total = _finite_number(stats['volume'], 3)
        mass_total = _finite_number(stats['mass'], 4)
        area_total = _finite_number(stats['area'], 3)
        if volume_total is not None:
            data['volume'] = volume_total
        if mass_total is not None:
            data['mass'] = mass_total
        if area_total is not None:
            data['area'] = area_total
    data['materials'] = materials
    bbox = None
    if root is not None:
        try:
            box = root.boundingBox
            if box is not None:
                mn = box.minPoint
                mx = box.maxPoint
                bbox_x = _finite_number(abs(float(mx.x) - float(mn.x)) * 10.0, 3)
                bbox_y = _finite_number(abs(float(mx.y) - float(mn.y)) * 10.0, 3)
                bbox_z = _finite_number(abs(float(mx.z) - float(mn.z)) * 10.0, 3)
                if bbox_x is not None and bbox_y is not None and bbox_z is not None:
                    bbox = {'x': bbox_x, 'y': bbox_y, 'z': bbox_z}
        except Exception:
            bbox = None
    if bbox:
        data['bbox'] = bbox
    return data


def _fusion_field_path(page_id, part_id, field):
    return 'pages/{}/connections/{}/{}'.format(page_id, part_id, field)


def _set_conn_fields(state, page_id, part_id, fields):
    page = _find_page(state, page_id)
    conn = _find_conn(page, part_id)
    if conn is None or not page:
        return False
    changed = False
    for key, value in fields.items():
        if conn.get(key) != value:
            conn[key] = value
            _bump(state, _fusion_field_path(page.get('id'), conn.get('id'), key))
            changed = True
    return changed


def _mutate_state(mutator):
    """Applica una modifica allo stato attivo (cloud con controllo versione, file o cache)."""
    if not _bridge or not _valid_state(_bridge.get('state')):
        raise RuntimeError('Nessun diagramma caricato.')
    source = _bridge.get('source')
    if source == 'cloud' and _cloud_ready():
        last_error = None
        for _attempt in range(3):
            row = _fetch_cloud_row()
            state = _deep_copy(row.get('state'))
            if not _valid_state(state):
                raise RuntimeError('Il diagramma cloud non e\' valido.')
            changed, messages = mutator(state)
            if not changed:
                _bridge['state'] = state
                _bridge['updatedAt'] = row.get('updated_at') or _now_iso()
                _save_cache()
                return messages
            updated = _patch_cloud_row(state, row.get('updated_at'), _page_name(state))
            if updated is None:
                last_error = 'conflitto di sincronizzazione'
                continue
            _bridge['state'] = state
            _bridge['updatedAt'] = updated.get('updated_at') or _now_iso()
            _bridge['source'] = 'cloud'
            _save_cache()
            _ensure_selection()
            return messages
        raise RuntimeError('Impossibile salvare sul cloud ({}). Riprova.'.format(last_error or 'errore sconosciuto'))
    state = _deep_copy(_bridge.get('state'))
    changed, messages = mutator(state)
    _bridge['state'] = state
    if changed:
        _bridge['updatedAt'] = _now_iso()
        if _bridge.get('path'):
            _write_bridge_file()
        _save_cache()
        _ensure_selection()
    return messages


def _conns_for_doc(state, doc_id, except_page_id=None, except_conn_id=None):
    """Tutte le parti collegate a un documento Fusion (stesso fusionDocId).

    Tra due parti omonime di una modifica singola conta una parte sola: la
    copia di passaggio (la parte attuale).
    """
    out = []
    seen = set()
    doc_id = str(doc_id or '').strip()
    if not doc_id or not _valid_state(state):
        return out
    for pg in state.get('pages') or []:
        if not isinstance(pg, dict):
            continue
        ctx = _page_link_context(pg)
        for conn in pg.get('connections') or []:
            if not isinstance(conn, dict) or conn.get('disconnected'):
                continue
            if str(conn.get('fusionDocId') or '').strip() != doc_id:
                continue
            owner = _owner_conn(pg, conn, ctx)
            if pg.get('id') == except_page_id and (
                    conn.get('id') == except_conn_id or owner.get('id') == except_conn_id):
                continue
            key = (str(pg.get('id') or ''), str(owner.get('id') or ''))
            if key in seen:
                continue
            seen.add(key)
            out.append((pg, owner))
    return out


def _doc_matches_conn(doc_info, conn):
    linked_id = str(conn.get('fusionDocId') or '')
    linked_name = str(conn.get('fusionName') or '')
    if not (linked_id or linked_name):
        return False
    doc_id = doc_info.get('id') or ''
    doc_name = doc_info.get('name') or ''
    if linked_id:
        # Il collegamento e' legato a uno specifico file Fusion: dopo "Salva con
        # nome" il nuovo file ha un altro id e non deve restare collegato alla parte.
        return bool(doc_id) and linked_id == doc_id
    return bool(linked_name and linked_name == doc_name)


def _sync_open_documents():
    """Se una parte è stata rinominata nel diagramma, rinomina il documento Fusion aperto collegato."""
    messages = []
    state = _bridge.get('state') if _bridge else None
    if not _valid_state(state) or not _app:
        return messages
    try:
        docs = _app.documents
        doc_count = int(docs.count)
    except Exception:
        return messages
    updates = []
    for i in range(doc_count):
        try:
            d = docs.item(i)
        except Exception:
            continue
        di = _document_info(d)
        if not di['name']:
            continue
        # Nomi diversi tra parti dello stesso file: non si rinomina a caso,
        # il segnale resta visibile nella palette.
        linked_names = set()
        if di['id']:
            for _pg, other in _conns_for_doc(state, di['id']):
                other_name = _part_name(other)
                if other_name:
                    linked_names.add(other_name)
        if len(linked_names) > 1:
            continue
        for pg in state.get('pages') or []:
            for conn in pg.get('connections') or []:
                if not _doc_matches_conn(di, conn):
                    continue
                part_name = _part_name(conn)
                if not part_name or _norm_part_name(part_name) == _norm_part_name(di['name']):
                    continue
                if str(conn.get('fusionName') or '') != di['name']:
                    continue
                try:
                    previous = _rename_document(d, part_name)
                    if previous:
                        updates.append((pg.get('id'), conn.get('id'), {'fusionName': part_name}))
                        messages.append('File Fusion rinominato: {} -> {}'.format(previous, part_name))
                except Exception as exc:
                    messages.append('Rinomina Fusion di {} non riuscita: {}'.format(di['name'], exc))
    if updates:
        def apply(next_state):
            changed = False
            for page_id, conn_id, fields in updates:
                changed = _set_conn_fields(next_state, page_id, conn_id, fields) or changed
            return changed, []
        try:
            _mutate_state(apply)
        except Exception as exc:
            messages.append('Salvataggio nomi Fusion non riuscito: {}'.format(exc))
    return messages


def _sync_fusion_bridge():
    """Sincronizza il modello Fusion attivo con la parte collegata: nome e dati."""
    messages = []
    state = _bridge.get('state') if _bridge else None
    if not _valid_state(state):
        return messages
    try:
        design = _get_design(required=False)
    except Exception:
        design = None
    if not design:
        return messages
    doc = _active_document()
    info = _document_info(doc)
    doc_name = info.get('name') or ''
    if not doc_name:
        return messages
    target = None
    pages = state.get('pages') or []
    if _selected_page and _selected_part:
        page = _find_page(state, _selected_page)
        conn = _find_conn(page, _selected_part)
        if conn is not None and _doc_matches_conn(info, conn):
            target = (page, conn)
    if target is None:
        for pg in pages:
            for conn in pg.get('connections') or []:
                if _doc_matches_conn(info, conn):
                    target = (pg, conn)
                    break
            if target is not None:
                break
    if target is None:
        return messages
    page, conn = target
    page_id = page.get('id')
    conn_id = conn.get('id')
    part_name = _part_name(conn)
    stored = str(conn.get('fusionName') or '')
    if not part_name:
        part_name = doc_name
    # Il nome importante è quello del diagramma: il file Fusion deve avere
    # sempre lo stesso nome della parte. Se il file è collegato a più parti con
    # nomi diversi non si rinomina: la palette mostra il segnale da allineare.
    linked_names = set()
    if info.get('id'):
        for _pg, other in _conns_for_doc(state, info.get('id')):
            other_name = _part_name(other)
            if other_name:
                linked_names.add(other_name)
    if part_name:
        linked_names.add(part_name)
    if part_name and _norm_part_name(part_name) != _norm_part_name(doc_name):
        if len(linked_names) > 1:
            messages.append('Nome da allineare: il file Fusion «{}» è collegato a parti con nomi diversi ({})'.format(doc_name, ', '.join(sorted(linked_names))))
        else:
            try:
                previous = _rename_document(doc, part_name)
                if previous:
                    messages.append('File Fusion rinominato: {} -> {}'.format(previous, part_name))
                doc_name = _clean_doc_name(doc.name) or part_name
            except Exception as exc:
                messages.append('Rinomina Fusion non riuscita: {}'.format(exc))
                doc_name = _clean_doc_name(doc.name) or doc_name
    data = _extract_fusion_data(design)
    data['document'] = doc_name
    stored_data = _parse_json_object(conn.get('fusionData'))
    stored_cmp = dict(stored_data)
    stored_cmp.pop('updatedAt', None)
    new_cmp = dict(data)
    new_cmp.pop('updatedAt', None)
    stored_id = str(conn.get('fusionDocId') or '')
    new_id = info.get('id') or stored_id
    # Il nome della parte nel diagramma non si cambia da Fusion.
    name_fields = {}
    # Salva nel cloud solo se il file Fusion ha cambiato davvero qualcosa:
    # così il diagramma non riceve aggiornamenti continui inutili.
    content_changed = (
        stored_cmp != new_cmp or
        str(conn.get('fusionName') or '') != doc_name or
        stored_id != new_id or
        not str(conn.get('fusionUpdatedAt') or '')
    )
    if not content_changed:
        if not name_fields:
            return messages
        fields = {}
    else:
        data['updatedAt'] = data.get('updatedAt') or _now_iso()
        fields = {
            'fusionName': doc_name,
            'fusionDocId': new_id,
            'fusionUpdatedAt': data['updatedAt'],
            'fusionData': _json_safe_dumps(data)
        }

    # Anche i dati Fusion aggiornati si scrivono su entrambe le parti omonime.
    dup_ids = []
    try:
        ctx = _page_link_context(page)
        owner = _owner_conn(page, conn, ctx)
        for dup in _duplicate_conns(page, owner, ctx):
            dup_id = str((dup or {}).get('id') or '')
            if dup_id and dup_id != str(conn_id) and dup_id not in dup_ids:
                dup_ids.append(dup_id)
        owner_id = str((owner or {}).get('id') or '')
        if owner_id and owner_id != str(conn_id) and owner_id not in dup_ids:
            dup_ids.append(owner_id)
    except Exception:
        dup_ids = []

    def apply(next_state):
        changed = _set_conn_fields(next_state, page_id, conn_id, fields) if fields else False
        if name_fields:
            changed = _set_conn_fields(next_state, page_id, conn_id, name_fields) or changed
        for dup_id in dup_ids:
            if fields and _set_conn_fields(next_state, page_id, dup_id, fields):
                changed = True
            if name_fields and _set_conn_fields(next_state, page_id, dup_id, name_fields):
                changed = True
        return changed, []

    try:
        _mutate_state(apply)
    except Exception as exc:
        messages.append('Salvataggio dati Fusion non riuscito: {}'.format(exc))
    return messages


def _auto_sync_fusion():
    messages = []
    if not _bridge or not _valid_state(_bridge.get('state')):
        return messages
    try:
        design = _get_design(required=False)
    except Exception:
        design = None
    if not design:
        return messages
    for step in (_sync_open_documents, _sync_fusion_bridge):
        try:
            for message in step():
                if message and message not in messages:
                    messages.append(message)
        except Exception:
            _log('Sincronizzazione Fusion non eseguita: {}'.format(traceback.format_exc()), 'warn')
    for message in messages:
        _log(message)
    return messages


def _export_fusion_csv():
    state = _bridge.get('state') if _bridge else None
    if not _valid_state(state):
        raise RuntimeError('Nessun diagramma caricato.')
    rows = []
    for page in state.get('pages') or []:
        index = _box_index(page)
        for conn in page.get('connections') or []:
            if conn.get('disconnected'):
                continue
            if not (conn.get('fusionDocId') or conn.get('fusionName') or conn.get('fusionData')):
                continue
            summary = _part_summary(page, conn, index)
            data = _parse_json_object(conn.get('fusionData'))
            bbox = data.get('bbox') if isinstance(data.get('bbox'), dict) else {}
            params = []
            for p in data.get('parameters') or []:
                if not isinstance(p, dict):
                    continue
                value = ' '.join(x for x in [str(p.get('value') or ''), str(p.get('unit') or '')] if x)
                params.append('{}={}'.format(p.get('name') or '', value))
            def num(value, digits):
                try:
                    return _format_number(round(float(value), digits))
                except Exception:
                    return ''
            rows.append([
                page.get('name') or '',
                summary['phase'],
                summary['zone'],
                summary['title'],
                summary['file'],
                conn.get('fusionName') or data.get('document') or '',
                conn.get('fusionUpdatedAt') or data.get('updatedAt') or '',
                data.get('bodies', ''),
                data.get('components', ''),
                num(data.get('volume'), 3),
                num(data.get('mass'), 4),
                num(data.get('area'), 3),
                num(bbox.get('x'), 2),
                num(bbox.get('y'), 2),
                num(bbox.get('z'), 2),
                ', '.join(data.get('materials') or []),
                ' | '.join(params)
            ])
    if not rows:
        raise RuntimeError('Nessuna parte collegata a Fusion 360.')
    filename = 'dati_fusion_{}.csv'.format(time.strftime('%Y%m%d_%H%M'))
    path = os.path.join(EXPORT_DIR, filename)
    _ensure_dirs()
    with io.open(path, 'w', encoding='utf-8-sig', newline='') as handle:
        writer = csv.writer(handle, delimiter=';')
        writer.writerow(['Pagina', 'Fase', 'Zona', 'Modifica', 'Parte', 'File Fusion', 'Aggiornato',
                         'Corpi', 'Componenti', 'Volume (cm3)', 'Massa (kg)', 'Area (cm2)',
                         'X (mm)', 'Y (mm)', 'Z (mm)', 'Materiali', 'Parametri Fusion'])
        writer.writerows(rows)
    return path



def _remember_baricentro_part(row_id, part_id, doc_id, name):
    """Ricorda in locale la parte/documento presente in Baricentro."""
    parts = _settings.get('baricentro_parts')
    if not isinstance(parts, dict):
        parts = {}
    info = {'name': str(name or '').strip(), 'rowId': str(row_id or ''), 'partId': str(part_id or '')}
    if part_id:
        parts['p:' + str(part_id)] = dict(info)
    if doc_id:
        parts['d:' + str(doc_id)] = dict(info)
    _settings['baricentro_parts'] = parts
    _baricentro_parts_cache.update({'at': 0.0, 'map': {}})


def _baricentro_parts_map(force=False):
    """Mappa 'p:<partId>' e 'd:<docId>' -> macchina presente in Baricentro.

    Serve per le etichette «Collegato a Baricentro» accanto ai file.
    """
    now = time.time()
    cached = _baricentro_parts_cache.get('map') or {}
    if not force and cached and now - float(_baricentro_parts_cache.get('at') or 0) < 8:
        return cached
    local = {}
    saved = _settings.get('baricentro_parts')
    if isinstance(saved, dict):
        for key, value in saved.items():
            if isinstance(value, dict):
                local[str(key)] = dict(value)
    result = local
    if _baricentro_ready():
        try:
            cfg = _baricentro_settings()
            query = urllib.parse.quote(json.dumps({'method': 'limit', 'values': [200]}), safe='')
            path = '/tablesdb/{}/tables/machines/rows?queries%5B%5D={}'.format(
                urllib.parse.quote(cfg['db'], safe=''), query)
            res = _baricentro_request('GET', path, timeout=6)
            rows = res.get('rows') if isinstance(res, dict) else None
            if isinstance(rows, list):
                fetched = {}
                for row in rows:
                    if not isinstance(row, dict):
                        continue
                    meta = _parse_json_object(row.get('meta'))
                    part_id = str(row.get('partId') or meta.get('partId') or '').strip()
                    doc_id = str(row.get('fusionDocId') or meta.get('fusionDocId') or '').strip()
                    info = {
                        'name': str(row.get('name') or meta.get('name') or '').strip(),
                        'rowId': str(row.get('$id') or ''),
                        'partId': part_id,
                    }
                    if part_id:
                        fetched['p:' + part_id] = dict(info)
                    if doc_id:
                        fetched['d:' + doc_id] = dict(info)
                result = fetched
        except Exception:
            result = local
    _baricentro_parts_cache.update({'at': now, 'map': result})
    return result


def _links_for_document(state, doc_id, doc_name):
    """Parti del diagramma collegate a un documento Fusion.

    Un collegamento vale solo se sulla parte c'è un riferimento Fusion
    (fusionDocId, oppure fusionName per i collegamenti vecchi senza ID).
    Il solo nome della parte non basta: un file nuovo con lo stesso nome va
    suggerito, non considerato già collegato.
    """
    links = []
    if not _valid_state(state):
        return links
    doc_id = str(doc_id or '').strip()
    wanted = _norm_part_name(doc_name)
    for page in state.get('pages') or []:
        if not isinstance(page, dict):
            continue
        ctx = _page_link_context(page)
        seen = set()
        for conn in page.get('connections') or []:
            if not isinstance(conn, dict) or conn.get('disconnected'):
                continue
            linked_id = str(conn.get('fusionDocId') or '').strip()
            linked_name = _norm_part_name(conn.get('fusionName'))
            if doc_id:
                # Con l'ID documento vale solo quello: nessun ripiego sul nome.
                matched = bool(linked_id) and linked_id == doc_id
            else:
                matched = bool(linked_name and wanted and linked_name == wanted)
            if not matched:
                continue
            owner = _owner_conn(page, conn, ctx)
            oid = str(owner.get('id') or '')
            if oid in seen:
                continue
            seen.add(oid)
            links.append({
                'pageId': str(page.get('id') or ''),
                'pageName': str(page.get('name') or ''),
                'partId': oid,
                'partName': _part_name(owner) or str(conn.get('fusionName') or owner.get('fusionName') or ''),
                'fusionName': str(owner.get('fusionName') or conn.get('fusionName') or ''),
            })
    return links


def _find_suggested_part(state, doc_id, doc_name):
    """Parte del diagramma con lo stesso nome del file Fusion (file non collegato)."""
    wanted = _norm_part_name(doc_name)
    if not wanted or not _valid_state(state):
        return None
    candidates = []
    for page in state.get('pages') or []:
        if not isinstance(page, dict):
            continue
        ctx = _page_link_context(page)
        seen = set()
        for conn in page.get('connections') or []:
            if not isinstance(conn, dict) or conn.get('disconnected'):
                continue
            # Tra due omonime di una modifica singola si considera solo la
            # copia di passaggio, così l'add-in vede una parte sola.
            owner = _owner_conn(page, conn, ctx)
            oid = str(owner.get('id') or '')
            if not oid or oid in seen:
                continue
            part_name = _part_name(owner)
            names = set()
            for raw in (
                part_name,
                owner.get('file'),
                owner.get('manualFile') if owner.get('fileManual') is True else '',
                owner.get('lockedFile') if owner.get('fileLocked') is True else '',
            ):
                normalized = _norm_part_name(raw)
                if normalized:
                    names.add(normalized)
            if wanted not in names:
                continue
            seen.add(oid)
            linked_id = str(owner.get('fusionDocId') or '').strip()
            linked_name = _norm_part_name(owner.get('fusionName'))
            occupied = False
            if linked_id:
                occupied = linked_id != str(doc_id or '').strip()
            elif linked_name or owner.get('fusionData'):
                occupied = True
            # Controlla anche la parte omonima collegata dalla copia di passaggio.
            for dup in _duplicate_conns(page, owner, ctx):
                dup_id = str(dup.get('fusionDocId') or '').strip()
                dup_name = _norm_part_name(dup.get('fusionName'))
                if dup_id and dup_id != str(doc_id or '').strip():
                    occupied = True
                elif not dup_id and (dup_name or dup.get('fusionData')):
                    occupied = True
            candidates.append({
                'occupied': occupied,
                'samePage': str(page.get('id') or '') == str(_selected_page or ''),
                'pageId': str(page.get('id') or ''),
                'pageName': str(page.get('name') or ''),
                'partId': oid,
                'partName': part_name or str(doc_name or ''),
            })
    if not candidates:
        return None
    candidates.sort(key=lambda c: (1 if c['occupied'] else 0, 0 if c['samePage'] else 1))
    best = candidates[0]
    return {
        'pageId': best['pageId'],
        'pageName': best['pageName'],
        'partId': best['partId'],
        'partName': best['partName'],
    }


def _follow_active_document(force=False):
    """Seleziona nella palette la parte del file Fusion attivo.

    File collegato -> sua parte. File non collegato -> parte con lo stesso
    nome, se esiste. Nessuna corrispondenza -> nessuna parte selezionata,
    cosi' non resta il collegamento del file precedente.
    """
    global _follow_doc_key, _follow_empty_key, _selected_page, _selected_part
    state = _bridge.get('state') if _bridge else None
    if not _valid_state(state) or not _app:
        return
    doc = _active_document()
    info = _document_info(doc)
    doc_id = info.get('id') or ''
    doc_name = info.get('name') or ''
    if not doc_name:
        return
    try:
        if not _get_design(required=False):
            return
    except Exception:
        return
    key = doc_id or doc_name
    if not force and _follow_doc_key == key:
        return
    _follow_doc_key = key
    changed = False
    links = _links_for_document(state, doc_id, doc_name)
    target = None
    if links:
        for item in links:
            if item['partId'] == str(_selected_part or '') and item['pageId'] == str(_selected_page or ''):
                target = item
                break
        if target is None:
            target = links[0]
        _follow_empty_key = ''
    else:
        target = _find_suggested_part(state, doc_id, doc_name)
        _follow_empty_key = '' if target else key
    if target:
        if _selected_page != target['pageId'] or _selected_part != target['partId']:
            _selected_page = target['pageId']
            _selected_part = target['partId']
            changed = True
    else:
        if _selected_part is not None:
            _selected_part = None
            changed = True
        pages = state.get('pages') or []
        page_ids = [page.get('id') for page in pages]
        if _selected_page not in page_ids:
            _selected_page = page_ids[0] if page_ids else None
            changed = True
    if changed:
        _settings['last_page_id'] = _selected_page or ''
        _settings['last_part_id'] = _selected_part or ''
        _save_settings()


def _active_document_summary(baricentro_map=None):
    """File attivo in Fusion e stato del collegamento a diagramma e Baricentro."""
    doc = _active_document()
    info = _document_info(doc)
    doc_name = info.get('name') or ''
    doc_id = info.get('id') or ''
    has_design = False
    try:
        has_design = bool(_get_design(required=False))
    except Exception:
        has_design = False
    state = _bridge.get('state') if _bridge else None
    bmap = baricentro_map if isinstance(baricentro_map, dict) else {}
    links = _links_for_document(state, doc_id, doc_name)
    primary = None
    for item in links:
        if item['partId'] == str(_selected_part or '') and item['pageId'] == str(_selected_page or ''):
            primary = item
            break
    if primary is None and links:
        primary = links[0]
    suggested = None
    if not links:
        found = _find_suggested_part(state, doc_id, doc_name)
        if found:
            suggested = dict(found)
            suggested['baricentroLinked'] = bool(_bary_for_part(bmap, found['partId'], doc_id))
    bary = _bary_for_part(bmap, primary['partId'] if primary else '', doc_id)
    target_name = primary['partName'] if primary else ''
    name_mismatch = bool(doc_name and target_name and _norm_part_name(doc_name) != _norm_part_name(target_name))
    return {
        'name': doc_name,
        'id': doc_id,
        'hasDesign': has_design,
        'linked': bool(links),
        'linkCount': len(links),
        'partId': primary['partId'] if primary else '',
        'pageId': primary['pageId'] if primary else '',
        'partName': primary['partName'] if primary else '',
        'pageName': primary['pageName'] if primary else '',
        'nameMismatch': name_mismatch,
        'nameTarget': target_name,
        'linkedParts': links,
        'suggestedPart': suggested,
        'baricentroLinked': bool(bary),
        'baricentroName': str((bary or {}).get('name') or ''),
    }


# --------------------------------------------------------------------------
# UI state per la palette
# --------------------------------------------------------------------------

def _ui_state():
    state = _bridge.get('state') if _bridge else None
    valid = _valid_state(state)
    url, key, diagram_id = _cloud_settings()
    bmap = _baricentro_parts_map()
    payload = {
        'ok': True,
        'hasBridge': valid,
        'source': _bridge.get('source') if _bridge else '',
        'updatedAt': _bridge.get('updatedAt') if _bridge else '',
        'diagramId': diagram_id,
        'diagramName': _page_name(state) if valid else '',
        'cloudConfigured': bool(url and key),
        'projectDir': _settings.get('project_dir') or '',
        'dataFolder': DATA_DIR,
        'baricentro': {
            'configured': _baricentro_ready(),
            'authMode': 'password' if _baricentro_password() else '',
            'ownPassword': bool(str(_settings.get('baricentro_password') or '').strip()),
            'passwordFromStep': (not str(_settings.get('baricentro_password') or '').strip()) and bool(_baricentro_password()),
            'lastSent': _settings.get('baricentro_last_sent') or '',
            'lastName': _settings.get('baricentro_last_name') or '',
        },
        'settings': {
            'projectDir': _settings.get('project_dir') or '',
            'supabaseUrl': (url or ''),
            'supabaseKey': (key or ''),
            'diagramId': diagram_id,
            'unit': _settings.get('unit') or 'mm',
            'autoRename': bool(_settings.get('auto_rename')),
            'autoRefresh': bool(_settings.get('auto_refresh'))
        },
        'hasDesign': False,
        'designName': '',
        'parameterCount': 0,
        'mappingCount': 0,
        'pages': [],
        'pageId': _selected_page,
        'partId': _selected_part,
        'parts': [],
        'selectedPart': None,
        'params': [],
        'tree': [],
        'messages': list(reversed(_last_log[-14:])),
        'variantPath': '',
        'variantExists': False
    }

    design = None
    mapping = {}
    try:
        design = _get_design(required=False)
        if design:
            payload['hasDesign'] = True
            payload['designName'] = _design_name(design)
            payload['parameterCount'] = design.userParameters.count
            mapping = _read_mapping(design)
            payload['mappingCount'] = len(mapping)
    except Exception:
        _log('Lettura design non riuscita: {}'.format(traceback.format_exc()), 'warn')

    try:
        payload['activeDocument'] = _active_document_summary(bmap)
    except Exception:
        payload['activeDocument'] = {
            'name': payload.get('designName') or '',
            'id': '',
            'hasDesign': payload['hasDesign'],
            'linked': False,
            'linkCount': 0,
            'partId': '',
            'pageId': '',
            'partName': '',
            'pageName': '',
            'nameMismatch': False,
            'nameTarget': '',
            'linkedParts': [],
            'suggestedPart': None,
            'baricentroLinked': False,
            'baricentroName': '',
        }

    if valid:
        pages = state.get('pages') or []
        payload['pages'] = [{'id': page.get('id'), 'name': page.get('name') or 'Senza nome',
                             'parts': len([c for c in _display_connections(page) if _part_name(c)])}
                            for page in pages]
        try:
            _ensure_selection()
            page = _find_page(state, _selected_page)
            index = _box_index(page)
            names = _global_names(state)
            connections = _display_connections(page)
            payload['parts'] = [_part_summary(page, conn, index, bmap) for conn in connections if _part_name(conn)]
            payload['unnamedCount'] = len([c for c in connections if not _part_name(c)])
            conn = _find_conn(page, _selected_part)
            if conn is not None:
                payload['selectedPart'] = _part_summary(page, conn, index, bmap)
                values = _conn_values(conn, names)
                for slot in range(5):
                    param = None
                    mapped_name = ''
                    if design:
                        entry = mapping.get(slot) or {}
                        mapped_name = entry.get('fusion') or ''
                        param = _find_param(design, mapping, slot, names[slot])
                    payload['params'].append({
                        'slot': slot,
                        'name': names[slot],
                        'value': values[slot],
                        'fusionName': param.name if param else (
                            mapped_name or _sanitize_name(names[slot], 'Parametro_' + chr(65 + slot))),
                        'exists': param is not None,
                        'unit': (param.unit if param else _settings.get('unit') or 'mm') or ''
                    })
                variant = _variant_path()
                payload['variantPath'] = variant
                payload['variantExists'] = bool(variant and os.path.exists(variant))

            tree = []
            for phase in page.get('phases') or []:
                levels = []
                for level in phase.get('levels') or []:
                    boxes = []
                    for box in level.get('boxes') or []:
                        box_parts = []
                        for conn in connections:
                            if conn.get('targetBoxId') == box.get('id') and _part_name(conn):
                                box_parts.append(_part_summary(page, conn, index, bmap))
                        boxes.append({
                            'id': box.get('id'),
                            'title': box.get('title') or '',
                            'priority': box.get('priority') or 'p1',
                            'parts': box_parts
                        })
                    levels.append({'id': level.get('id'), 'name': level.get('name') or '', 'boxes': boxes})
                tree.append({
                    'id': phase.get('id'),
                    'name': phase.get('name') or '',
                    'color': phase.get('color') or '#22c55e',
                    'levels': levels
                })
            payload['tree'] = tree
        except Exception:
            payload['ok'] = False
            payload['error'] = traceback.format_exc()
            _log('Stato palette non costruito: {}'.format(traceback.format_exc()), 'warn')

    return payload


# --------------------------------------------------------------------------
# Azioni dalla palette
# --------------------------------------------------------------------------

def _flash(level, text):
    return {'flash': {'level': level, 'text': text}}


def _require_bridge():
    if not _bridge or not _valid_state(_bridge.get('state')):
        raise RuntimeError('Nessun diagramma caricato. Usa "Carica JSON" o configura il cloud.')
    return _bridge


def _select_from_payload(payload):
    global _selected_page, _selected_part, _follow_empty_key
    page_id = payload.get('pageId')
    part_id = payload.get('partId')
    if page_id:
        _selected_page = page_id
        _selected_part = None
    if part_id:
        _selected_part = part_id
        _follow_empty_key = ''
    _ensure_selection()
    _save_settings()


def _link_active_fusion():
    """Collega il documento Fusion attivo alla parte selezionata nel diagramma."""
    global _follow_doc_key, _follow_empty_key, _selected_part
    if not _selected_page or not _selected_part:
        raise RuntimeError('Seleziona prima una parte.')
    design = _get_design()
    doc = _active_document()
    info = _document_info(doc)
    doc_name = info.get('name') or ''
    if not doc_name:
        raise RuntimeError('Nessun documento Fusion attivo.')
    state = _bridge.get('state')
    page = _find_page(state, _selected_page)
    conn = _find_conn(page, _selected_part)
    if conn is None:
        raise RuntimeError('Parte non trovata nel diagramma.')
    ctx = _page_link_context(page)
    selected_conn = conn
    # Tra due omonime di una modifica singola il collegamento va sempre sulla
    # parte attuale (la copia di passaggio), mai sulla sorgente.
    conn = _owner_conn(page, conn, ctx)
    duplicates = [d for d in _duplicate_conns(page, conn, ctx)
                  if str(d.get('id') or '') != str(conn.get('id') or '')]
    part_name = _part_name(conn) or _part_name(selected_conn)
    messages = []
    doc_id = info.get('id') or ''
    others = _conns_for_doc(state, doc_id, _selected_page, str(conn.get('id') or ''))
    other_names = []
    for _pg, other in others:
        other_name = _part_name(other) or str(other.get('fusionName') or '').strip()
        if other_name and other_name not in other_names:
            other_names.append(other_name)
    if other_names:
        messages.append('File Fusion già collegato a «{}»: il collegamento resta, questo si aggiunge'.format(other_names[0]))
    other_conflict = any(_norm_part_name(n) != _norm_part_name(part_name) for n in other_names)
    if part_name and _norm_part_name(part_name) != _norm_part_name(doc_name) and other_conflict:
        messages.append('Nome da allineare: il file Fusion è collegato a parti con nomi diversi')
    elif part_name and _norm_part_name(part_name) != _norm_part_name(doc_name):
        try:
            previous = _rename_document(doc, part_name)
            if previous:
                messages.append('File Fusion rinominato: {} -> {}'.format(previous, part_name))
            doc_name = _clean_doc_name(doc.name) or part_name
        except Exception as exc:
            messages.append('Rinomina Fusion non riuscita: {}'.format(exc))
            doc_name = _clean_doc_name(doc.name) or doc_name
    info = _document_info(doc)
    doc_name = info.get('name') or doc_name
    data = _extract_fusion_data(design)
    data['document'] = doc_name
    data['updatedAt'] = data.get('updatedAt') or _now_iso()
    fields = {
        'fusionName': doc_name,
        'fusionDocId': info.get('id') or '',
        'fusionUpdatedAt': data['updatedAt'],
        'fusionData': _json_safe_dumps(data)
    }
    if not part_name:
        fields['fileManual'] = True
        fields['manualFile'] = doc_name
        fields['file'] = doc_name
        fields['fileLocked'] = False
    page_id = _selected_page
    conn_id = str(conn.get('id') or _selected_part)
    dup_ids = [str(d.get('id') or '') for d in duplicates
               if str(d.get('id') or '') and str(d.get('id') or '') != conn_id]

    def apply(next_state):
        changed = _set_conn_fields(next_state, page_id, conn_id, fields)
        # Le due parti omonime di una modifica singola valgono come una parte
        # sola: il collegamento Fusion si scrive su entrambe, così nel diagramma
        # tutte e due hanno la targhetta e risultano collegate.
        for dup_id in dup_ids:
            if _set_conn_fields(next_state, page_id, dup_id, fields):
                changed = True
        return changed, []

    _mutate_state(apply)
    if str(_selected_part or '') != conn_id:
        _selected_part = conn_id
        _settings['last_part_id'] = conn_id
        _save_settings()
    _follow_doc_key = info.get('id') or doc_name or ''
    _follow_empty_key = ''
    text = 'Modello Fusion collegato: {}'.format(doc_name)
    if messages:
        text += ' · ' + ' · '.join(messages)
    return text


def _handle_action(action, payload):
    global _selected_page, _selected_part

    if action == 'ready':
        if _bridge is None:
            cached = _read_cache()
            if cached:
                try:
                    _load_payload(cached, 'cache')
                except Exception:
                    _log('Cache non caricata: {}'.format(traceback.format_exc()), 'warn')
        _baricentro_parts_cache['at'] = 0.0
        if _bridge:
            _ensure_selection()
            # All'apertura della palette segue il file attivo in Fusion.
            _follow_active_document(force=True)
        return _flash('info', 'Ponte pronto.')

    if action == 'refreshCloud':
        if not _cloud_ready():
            if _bridge and _bridge.get('path'):
                _load_payload(_read_json_file(_bridge['path']), 'file', _bridge['path'])
                return {} if payload.get('silent') else _flash('success', 'File ponte ricaricato.')
            raise RuntimeError('Cloud non configurato: apri Impostazioni o carica un file ponte.')
        row = _fetch_cloud_row()
        payload_state = {
            'format': 'cascade-fusion-bridge',
            'version': 1,
            'diagramId': _cloud_settings()[2],
            'supabase': {'url': _cloud_settings()[0], 'anonKey': _cloud_settings()[1]},
            'state': row.get('state'),
            'updatedAt': row.get('updated_at'),
            'name': row.get('name')
        }
        _load_payload(payload_state, 'cloud')
        _follow_active_document(force=False)
        if payload.get('silent'):
            return {}
        return _flash('success', 'Diagramma aggiornato dal cloud.')

    if action == 'refreshActive':
        # Rilegge il file attivo in Fusion e l'elenco parti di Baricentro:
        # lo stato aggiornato viene rimandato alla palette.
        _follow_active_document(force=False)
        _baricentro_parts_cache['at'] = 0.0
        return {}

    if action == 'loadJson':
        path = _pick_file('Apri diagramma o ponte Fusion', 'JSON (*.json)')
        if not path:
            return {}
        _load_payload(_read_json_file(path), 'file', path)
        message = 'Caricato: {}'.format(os.path.basename(path))
        if _cloud_ready():
            message += ' Premi Aggiorna per collegarti al cloud.'
        return _flash('success', message)

    if action == 'selectPage':
        _select_from_payload(payload)
        return {}

    if action == 'selectPart':
        _select_from_payload(payload)
        if payload.get('linkActive'):
            _require_bridge()
            return _flash('success', _link_active_fusion())
        return {}

    if action == 'saveSettings':
        data = payload.get('settings') if isinstance(payload.get('settings'), dict) else payload
        _settings['project_dir'] = str(data.get('projectDir') or '').strip()
        _settings['supabase_url'] = str(data.get('supabaseUrl') or '').strip().rstrip('/')
        _settings['supabase_key'] = str(data.get('supabaseKey') or '').strip()
        diagram_id = str(data.get('diagramId') or '').strip()
        _settings['diagram_id'] = diagram_id or DEFAULT_DIAGRAM_ID
        unit = str(data.get('unit') if data.get('unit') is not None else 'mm').strip()
        _settings['unit'] = unit
        _settings['auto_rename'] = bool(data.get('autoRename'))
        _settings['auto_refresh'] = bool(data.get('autoRefresh'))
        info = _project_config(_settings.get('project_dir'))
        if not _settings['supabase_url'] and info.get('url'):
            _settings['supabase_url'] = info['url']
        if not _settings['supabase_key'] and info.get('key'):
            _settings['supabase_key'] = info['key']
        if _settings['diagram_id'] == DEFAULT_DIAGRAM_ID and info.get('diagram_id'):
            _settings['diagram_id'] = info['diagram_id']
        _save_settings()
        if _settings.get('auto_rename'):
            try:
                _auto_rename_fusion()
            except Exception:
                pass
        return _flash('success', 'Impostazioni salvate.')

    if action == 'saveBaricentroSettings':
        data = payload.get('baricentro') if isinstance(payload.get('baricentro'), dict) else payload
        password = str(data.get('password') or '').strip()
        if password:
            _settings['baricentro_password'] = password
            _baricentro_session.update({'password': '', 'cookie': ''})
        _save_settings()
        if not _baricentro_ready():
            return _flash('warn', 'Inserisci la password di Baricentro e premi Salva password e verifica.')
        try:
            _baricentro_test()
        except Exception as exc:
            return _flash('error', 'Password salvata, ma il collegamento non risponde: {}'.format(exc))
        return _flash('success', 'Baricentro collegato: password verificata. Premi “Invia STEP a Baricentro” per caricare lo STEP.')

    if action == 'testBaricentro':
        _baricentro_test()
        return _flash('success', 'Collegamento a Baricentro riuscito.')

    if action == 'sendToBaricentro':
        linked_note = ''
        try:
            state = _bridge.get('state') if _bridge else None
            doc = _active_document()
            info = _document_info(doc)
            if _valid_state(state) and info.get('name') and _selected_page and _selected_part:
                links = _links_for_document(state, info.get('id') or '', info.get('name') or '')
                if not links:
                    # Primo invio: collega il file Fusion alla parte del diagramma.
                    linked_note = _link_active_fusion() + ' · '
        except Exception as exc:
            _log('Collegamento Fusion prima dell\'invio non riuscito: {}'.format(exc), 'warn')
        result = _baricentro_send_step()
        _baricentro_parts_cache['at'] = 0.0
        kb = max(1, int(round(result['size'] / 1024.0)))
        if result.get('updated'):
            text = 'STEP aggiornato in Baricentro: «{}» ({} KB). Baricentro lo applica subito.'.format(result['name'], kb)
        else:
            text = 'STEP inviato a Baricentro: «{}» ({} KB). Baricentro lo importa subito.'.format(result['name'], kb)
        return _flash('success', linked_note + text)

    if action == 'pickProjectFolder':
        folder = _pick_folder('Scegli la cartella del progetto Diagramma Cascata')
        if not folder:
            return {}
        _settings['project_dir'] = folder
        info = _project_config(folder)
        if info.get('url'):
            _settings['supabase_url'] = info['url']
        if info.get('key'):
            _settings['supabase_key'] = info['key']
        if info.get('diagram_id'):
            _settings['diagram_id'] = info['diagram_id']
        _save_settings()
        return _flash('success', 'Cartella collegata. Configurazione Supabase letta dal progetto.')

    if action == 'applyFusion':
        _require_bridge()
        slots = payload.get('slots') or []
        result = _apply_fusion_slots(slots)
        renamed = result.get('renamed') or []
        text = 'Fusion aggiornato ({} parametri).'.format(len(result.get('results') or []))
        if renamed:
            text += ' Rinominati: {}.'.format(', '.join(renamed))
        errors = [r for r in result.get('results') or [] if r.get('error')]
        if errors:
            return _flash('warn', text + ' Alcuni parametri hanno errori: ' + '; '.join(
                '{}: {}'.format(item.get('fusionName'), item.get('error')) for item in errors))
        return _flash('success', text)

    if action == 'saveDiagram':
        _require_bridge()
        slots = payload.get('slots') or []
        names = {}
        values = {}
        for item in slots:
            try:
                slot = int(item.get('slot'))
            except Exception:
                continue
            names[slot] = item.get('name')
            values[slot] = item.get('value')
        result = _push_updates(names, values)
        _save_settings()
        where = 'cloud' if result.get('source') == 'cloud' else (
            'file ponte' if result.get('source') == 'file' else 'cache locale')
        text = 'Diagramma salvato ({}).'.format(where)
        if not result.get('partFound'):
            text += ' Attenzione: la parte selezionata non esiste piu\' nel diagramma.'
        return _flash('success', text)

    if action == 'applyBoth':
        _require_bridge()
        slots = payload.get('slots') or []
        names = {}
        values = {}
        for item in slots:
            try:
                slot = int(item.get('slot'))
            except Exception:
                continue
            names[slot] = item.get('name')
            values[slot] = item.get('value')
        push_result = _push_updates(names, values)
        where = 'cloud' if push_result.get('source') == 'cloud' else (
            'file ponte' if push_result.get('source') == 'file' else 'cache locale')
        try:
            fusion_result = _apply_fusion_slots(slots)
        except Exception as exc:
            return _flash('warn', 'Diagramma salvato ({}), ma Fusion non aggiornato: {}'.format(where, exc))
        errors = [r for r in fusion_result.get('results') or [] if r.get('error')]
        renamed = fusion_result.get('renamed') or []
        text = 'Diagramma salvato ({}) e Fusion aggiornato.'.format(where)
        if renamed:
            text += ' Rinominati: {}.'.format(', '.join(renamed))
        if errors:
            return _flash('warn', text + ' Errori: ' + '; '.join(
                '{}: {}'.format(item.get('fusionName'), item.get('error')) for item in errors))
        return _flash('success', text)

    if action == 'readFusion':
        _require_bridge()
        data = _read_fusion_slots()
        slots = data.get('slots') or []
        names = {}
        values = {}
        for item in slots:
            try:
                slot = int(item.get('slot'))
            except Exception:
                continue
            names[slot] = item.get('diagramName')
            values[slot] = item.get('value')
        actual = [item for item in slots if item.get('exists')]
        if not actual:
            return _flash('warn', 'Nessun parametro Fusion trovato. Premi prima "Solo Fusion" per crearli.')
        result = _push_updates(names, values)
        _write_mapping_from_state()
        where = 'cloud' if result.get('source') == 'cloud' else (
            'file ponte' if result.get('source') == 'file' else 'cache locale')
        return _flash('success', 'Letti {} parametri da Fusion e salvati nel diagramma ({}).'.format(
            len(actual), where))

    if action == 'linkFusionActive':
        _require_bridge()
        return _flash('success', _link_active_fusion())

    if action == 'syncFusion':
        _require_bridge()
        messages = []
        state = _bridge.get('state') if _bridge else None
        page = _find_page(state, _selected_page)
        conn = _find_conn(page, _selected_part)
        if conn is not None and not (conn.get('fusionDocId') or conn.get('fusionName') or conn.get('fusionData')):
            try:
                if _get_design(required=False):
                    messages.append(_link_active_fusion())
            except Exception as exc:
                messages.append('Collegamento Fusion non riuscito: {}'.format(exc))
        for message in _sync_open_documents():
            if message and message not in messages:
                messages.append(message)
        for message in _sync_fusion_bridge():
            if message and message not in messages:
                messages.append(message)
        if not messages:
            messages = ['Modello Fusion già sincronizzato.']
        return _flash('success', 'Fusion: ' + ' · '.join(messages))

    if action == 'unlinkFusion':
        _require_bridge()
        if not _selected_page or not _selected_part:
            raise RuntimeError('Seleziona prima una parte.')
        fields = {'fusionName': '', 'fusionDocId': '', 'fusionUpdatedAt': '', 'fusionData': ''}
        page_id = _selected_page
        conn_id = _selected_part
        state = _bridge.get('state')
        page = _find_page(state, page_id)
        conn = _find_conn(page, conn_id)
        ctx = _page_link_context(page) if page else {}
        owner = _owner_conn(page, conn, ctx) if (page and conn) else conn
        targets = set([str(conn_id)])
        if owner is not None:
            targets.add(str(owner.get('id') or ''))
        if page and conn and owner is not None:
            for dup in _duplicate_conns(page, owner, ctx):
                if dup and dup.get('id'):
                    targets.add(str(dup.get('id')))

        def apply(next_state):
            changed = False
            for target_id in targets:
                if target_id and _set_conn_fields(next_state, page_id, target_id, fields):
                    changed = True
            return changed, []

        _mutate_state(apply)
        return _flash('success', 'Collegamento Fusion rimosso da entrambe le parti omonime.')

    if action == 'unlinkBaricentro':
        _require_bridge()
        if not _selected_page or not _selected_part:
            raise RuntimeError('Seleziona prima una parte.')
        removed = _baricentro_unlink_active()
        if removed:
            return _flash('success', 'Collegamento con Baricentro rimosso: la macchina è stata eliminata da Baricentro e la parte non riceve più invii automatici.')
        return _flash('success', 'Collegamento con Baricentro rimosso. Gli invii automatici sono disattivati per questa parte.')

    if action == 'exportFusionData':
        path = _export_fusion_csv()
        return _flash('success', 'Dati Fusion esportati: {}'.format(path))

    if action == 'pickVariantFile':
        _require_bridge()
        path = _pick_file('Scegli il file della variante', 'File supportati (*.step;*.stp;*.iges;*.igs;*.sat;*.smt;*.f3d;*.dxf;*.py;*.json;*.txt);;Tutti i file (*.*)')
        if not path:
            return {}
        if not _selected_page or not _selected_part:
            raise RuntimeError('Seleziona prima una parte.')
        _settings.setdefault('variant_files', {})[_variant_key(_selected_page, _selected_part)] = path
        _save_settings()
        return _flash('success', 'File collegato: {}'.format(os.path.basename(path)))

    if action == 'openVariantFile':
        path = _variant_path()
        if not path:
            raise RuntimeError('Nessun file collegato a questa parte.')
        _open_path(path)
        return {}

    if action == 'insertVariantFile':
        path = _variant_path()
        if not path:
            raise RuntimeError('Nessun file collegato a questa parte.')
        _insert_variant_file(path)
        return _flash('success', 'File inserito nel modello: {}'.format(os.path.basename(path)))

    if action == 'exportVariants':
        path = _export_variants_csv()
        return _flash('success', 'Elenco esportato: {}'.format(path))

    if action == 'openDataFolder':
        _ensure_dirs()
        _open_path(DATA_DIR)
        return {}

    if action == 'pickBridgeFile':
        path = _pick_file('Apri il ponte Fusion (.json)', 'JSON (*.json)')
        if not path:
            return {}
        _load_payload(_read_json_file(path), 'file', path)
        message = 'Ponte caricato: {}'.format(os.path.basename(path))
        if _cloud_ready():
            message += ' Premi Aggiorna per collegarti al cloud.'
        return _flash('success', message)

    if action == 'refreshNames':
        _require_bridge()
        renamed = _auto_rename_fusion()
        synced = _auto_sync_fusion()
        parts = []
        if renamed:
            parts.append('Rinominati in Fusion: {}'.format(', '.join(renamed)))
        parts.extend(synced)
        if parts:
            return _flash('success', ' · '.join(parts))
        return _flash('info', 'Nomi gia\' allineati.')

    return _flash('warn', 'Azione sconosciuta: {}'.format(action))


def _require_cloud_or_file():
    if _cloud_ready():
        return
    if _bridge and _bridge.get('path'):
        return
    raise RuntimeError('Cloud non configurato e nessun file ponte caricato. Apri Impostazioni o carica un JSON.')


def _write_mapping_from_state():
    design = _get_design(required=False)
    if not design or not _bridge:
        return
    names = _global_names(_bridge.get('state'))
    mapping = _read_mapping(design)
    entries = _resolve_slots(design, names, mapping)
    for entry in entries:
        if entry['param'] is not None:
            entry['fusion'] = entry['param'].name
    _write_mapping(design, entries)


# --------------------------------------------------------------------------
# Palette ed eventi
# --------------------------------------------------------------------------

_auto_send_busy = False


def _baricentro_link_active_for_doc(info, doc_key=''):
    """True se il file Fusion aperto ha già un collegamento attivo con Baricentro."""
    try:
        doc_id = str((info or {}).get('id') or '').strip()
        doc_name = str((info or {}).get('name') or '').strip()
        if not doc_id and not doc_name:
            return False
        part_id = ''
        try:
            link = _baricentro_diagram_link(doc_id, doc_name)
            part_id = str((link or {}).get('partId') or '').strip()
        except Exception:
            part_id = ''
        maps = []
        saved = _settings.get('baricentro_parts')
        if isinstance(saved, dict):
            maps.append(saved)
        cached = _baricentro_parts_cache.get('map') if isinstance(_baricentro_parts_cache, dict) else None
        if isinstance(cached, dict) and cached:
            maps.append(cached)
        for bmap in maps:
            if doc_id and bmap.get('d:' + doc_id):
                return True
            if part_id and bmap.get('p:' + part_id):
                return True
        return False
    except Exception:
        return False


def _baricentro_unlink_active():
    """Rompe il collegamento Baricentro del file/parte attiva.

    Elimina la macchina da Baricentro (e la pubblicazione sul diagramma, se
    presente), rimuove il ricordo locale del collegamento e ferma gli invii
    automatici per questa parte. Restituisce True se la macchina esisteva.
    """
    doc = _active_document()
    info = _document_info(doc)
    doc_id = str(info.get('id') or '').strip()
    doc_name = str(info.get('name') or '').strip()
    part_id = ''
    try:
        link = _baricentro_diagram_link(doc_id, doc_name)
        part_id = str((link or {}).get('partId') or '').strip()
    except Exception:
        part_id = ''
    if not part_id and _selected_part:
        part_id = str(_selected_part)
    removed = False
    if _baricentro_ready() and (doc_id or part_id):
        existing = _baricentro_find_machine(doc_id, part_id)
        row_id = str((existing or {}).get('$id') or '').strip()
        if row_id:
            cfg = _baricentro_settings()
            db = urllib.parse.quote(cfg['db'], safe='')
            row_q = urllib.parse.quote(row_id, safe='')
            # La pubblicazione sul diagramma usa lo stesso id della macchina.
            try:
                _baricentro_request('DELETE', '/tablesdb/{}/tables/published/rows/{}'.format(db, row_q))
            except Exception:
                pass
            meta = _parse_json_object(existing.get('meta'))
            for file_id in (existing.get('stepFileId'), meta.get('publishedModelFileId'), meta.get('modelFileId')):
                if file_id:
                    _baricentro_delete_file(str(file_id))
            try:
                _baricentro_request('DELETE', '/tablesdb/{}/tables/machines/rows/{}'.format(db, row_q))
                removed = True
            except Exception:
                raise
    # Toglie il ricordo locale del collegamento per documento e parte.
    parts = _settings.get('baricentro_parts')
    if isinstance(parts, dict):
        changed = False
        for key in list(parts.keys()):
            item = parts.get(key)
            if key == ('d:' + doc_id) or key == ('p:' + part_id):
                parts.pop(key, None)
                changed = True
                continue
            if isinstance(item, dict):
                item_part = str(item.get('partId') or '')
                item_row = str(item.get('rowId') or '')
                if (part_id and item_part == part_id) or (doc_id and key == ('d:' + doc_id)):
                    parts.pop(key, None)
                    changed = True
        if changed:
            _settings['baricentro_parts'] = parts
            _save_settings()
    _baricentro_parts_cache.update({'at': 0.0, 'map': {}})
    return removed


def _auto_send_step(doc=None):
    """Dopo ogni salvataggio in Fusion esporta lo STEP e lo invia a Baricentro."""
    global _auto_send_busy
    if _auto_save_busy or not _baricentro_ready():
        return
    try:
        doc = doc or _active_document()
        info = _document_info(doc)
        if not _get_design(required=False):
            return
    except Exception:
        return
    key = info.get('id') or info.get('name') or ''
    if not key:
        return
    # Si invia in automatico solo se questo file è già collegato a una
    # macchina Baricentro: il primo collegamento nasce con «Invia STEP a Baricentro».
    if not _baricentro_link_active_for_doc(info, key):
        return
    now = time.time()
    if now - _auto_send_recent.get(key, 0) < 2.5:
        return
    if _auto_send_busy:
        return
    _auto_send_recent[key] = now
    try:
        job = _baricentro_export_active()
        job['auto'] = True
    except Exception as exc:
        _log('Esportazione STEP automatica non riuscita: {}'.format(exc), 'error')
        return
    _auto_send_busy = True

    def worker():
        global _auto_send_busy
        try:
            result = _baricentro_upload_and_record(job)
            kb = max(1, int(round(result['size'] / 1024.0)))
            kind = 'aggiornato' if result.get('updated') else 'inviato'
            _log('STEP {} in automatico dopo il salvataggio: {} ({} KB)'.format(kind, result['name'], kb))
        except Exception as exc:
            _log('Invio automatico STEP non riuscito: {}'.format(exc), 'error')
        finally:
            _auto_send_busy = False
            try:
                if os.path.isfile(job.get('path') or ''):
                    os.remove(job['path'])
            except Exception:
                pass

    try:
        threading.Thread(target=worker, daemon=True).start()
    except Exception as exc:
        _auto_send_busy = False
        _log('Invio automatico STEP non avviato: {}'.format(exc), 'error')
    try:
        _send_state()
    except Exception:
        pass


class _DocumentSavedHandler(adsk.core.DocumentEventHandler):
    def __init__(self):
        super().__init__()

    def notify(self, args):
        try:
            doc = None
            try:
                doc = adsk.core.DocumentEventArgs.cast(args).document
            except Exception:
                doc = _active_document()
            _auto_send_step(doc)
        except Exception:
            _log('Evento salvataggio non gestito: {}'.format(traceback.format_exc()), 'warn')


class _DocumentActivatedHandler(adsk.core.DocumentEventHandler):
    def __init__(self):
        super().__init__()

    def notify(self, args):
        try:
            _follow_active_document(force=True)
        except Exception:
            pass
        try:
            _send_state()
        except Exception:
            pass


class _HtmlHandler(adsk.core.HTMLEventHandler):
    def __init__(self):
        super().__init__()

    def notify(self, args):
        try:
            html_args = adsk.core.HTMLEventArgs.cast(args)
            action = html_args.action or ''
            # Con il nuovo browser di Fusion sendInfoToHTML e' asincrono: la
            # risposta del JavaScript arriva come evento "response". Non e' un'azione.
            if action == 'response' or not action:
                return
            payload = {}
            if html_args.data:
                try:
                    payload = json.loads(html_args.data)
                except Exception:
                    payload = {}
            if action not in ('refreshCloud', 'ready'):
                _log('Azione palette: {}'.format(action))
            extra = _handle_action(action, payload)
            if not isinstance(extra, dict):
                extra = {}
        except Exception:
            error_text = traceback.format_exc()
            _log(error_text, 'error')
            extra = {'ok': False, 'error': error_text, 'flash': {'level': 'error', 'text': str(sys.exc_info()[1])}}
        _send_state(extra)


class _PaletteClosedHandler(adsk.core.UserInterfaceGeneralEventHandler):
    def __init__(self):
        super().__init__()

    def notify(self, args):
        try:
            _send_state({'flash': {'level': 'info', 'text': 'Palette chiusa.'}})
        except Exception:
            pass


class _ShowCommandExecuteHandler(adsk.core.CommandEventHandler):
    def __init__(self):
        super().__init__()

    def notify(self, args):
        try:
            _show_palette()
        except Exception:
            if _ui:
                _ui.messageBox('Cascade Bridge:\n{}'.format(traceback.format_exc()))


class _ShowCommandCreatedHandler(adsk.core.CommandCreatedEventHandler):
    def __init__(self):
        super().__init__()

    def notify(self, args):
        try:
            command = args.command
            on_execute = _ShowCommandExecuteHandler()
            command.execute.add(on_execute)
            _handlers.append(on_execute)
        except Exception:
            if _ui:
                _ui.messageBox('Cascade Bridge:\n{}'.format(traceback.format_exc()))


def _send_state(extra=None):
    payload = {}
    try:
        payload = _ui_state()
    except Exception:
        payload = {
            'ok': False,
            'error': traceback.format_exc(),
            'pages': [],
            'params': [],
            'messages': list(reversed(_last_log[-14:]))
        }
    if isinstance(extra, dict):
        payload.update(extra)
    try:
        palette = _ui.palettes.itemById(PALETTE_ID) if _ui else None
        if palette:
            palette.sendInfoToHTML('state', json.dumps(payload, ensure_ascii=False))
    except Exception:
        pass


def _show_palette():
    html_path = os.path.join(PALETTE_DIR, 'index.html')
    if not os.path.isfile(html_path):
        raise RuntimeError('File palette mancante: {}'.format(html_path))
    palette = _ui.palettes.itemById(PALETTE_ID)
    if not palette:
        # Percorso relativo al file .py con barre in avanti: Fusion lo trasforma
        # in un URL valido anche se il percorso di Windows contiene spazi o "\.
        html_url = 'palette/index.html'
        palette = _ui.palettes.add(PALETTE_ID, PALETTE_NAME, html_url, True, True, True, 480, 760, True)
        try:
            palette.dockingState = adsk.core.PaletteDockingStates.PaletteDockStateRight
        except Exception:
            pass
        on_html = _HtmlHandler()
        palette.incomingFromHTML.add(on_html)
        _handlers.append(on_html)
        on_closed = _PaletteClosedHandler()
        palette.closed.add(on_closed)
        _handlers.append(on_closed)
    palette.isVisible = True


# --------------------------------------------------------------------------
# Start / stop
# --------------------------------------------------------------------------

def run(context):
    global _app, _ui, _saved_handler, _activated_handler
    try:
        _app = adsk.core.Application.get()
        _ui = _app.userInterface
        _load_settings()

        # A ogni salvataggio lo STEP va in automatico a Baricentro, ma solo
        # per i file già collegati a Baricentro (primo invio dalla scheda).
        try:
            _saved_handler = _DocumentSavedHandler()
            _app.documentSaved.add(_saved_handler)
            _handlers.append(_saved_handler)
        except Exception:
            _saved_handler = None
            _log('Evento salvataggio non disponibile: {}'.format(traceback.format_exc()), 'warn')

        # Quando cambia il file attivo la palette aggiorna subito il collegamento al diagramma.
        try:
            _activated_handler = _DocumentActivatedHandler()
            _app.documentActivated.add(_activated_handler)
            _handlers.append(_activated_handler)
        except Exception:
            _log('Evento cambio documento non disponibile: {}'.format(traceback.format_exc()), 'warn')

        command_definition = _ui.commandDefinitions.itemById(CMD_ID)
        if not command_definition:
            command_definition = _ui.commandDefinitions.addButtonDefinition(
                CMD_ID, CMD_NAME,
                'Apre il ponte tra il Diagramma Cascata e Fusion: parametri, valori e file delle varianti.',
                ICON_FOLDER
            )
            on_created = _ShowCommandCreatedHandler()
            command_definition.commandCreated.add(on_created)
            _handlers.append(on_created)

        panel = _ui.allToolbarPanels.itemById(PANEL_ID)
        if panel is None:
            workspace = _ui.workspaces.itemById('FusionSolidEnvironment')
            if workspace:
                for tab_id in ('UtilitiesTab', 'ToolsTab', 'SolidTab'):
                    tab = workspace.toolbarTabs.itemById(tab_id)
                    if tab:
                        panel = tab.toolbarPanels.itemById(PANEL_ID)
                        if panel:
                            break
        if panel:
            control = panel.controls.itemById(CMD_ID)
            if control is None:
                control = panel.controls.addCommand(command_definition)
            try:
                control.isPromotedByDefault = True
                control.isPromoted = True
            except Exception:
                pass
        else:
            _log('Pannello Add-Ins non trovato: il pulsante Cascade Bridge non è stato aggiunto alla barra.', 'warn')

        _log('Cascade Bridge avviato. Clicca "Cascade Bridge" nella scheda Utilità.')
    except Exception:
        if _ui:
            _ui.messageBox('Cascade Bridge non avviato:\n{}'.format(traceback.format_exc()))


def stop(context):
    global _saved_handler, _activated_handler
    try:
        if _app is not None and _saved_handler is not None:
            _app.documentSaved.remove(_saved_handler)
    except Exception:
        pass
    _saved_handler = None
    try:
        if _app is not None and _activated_handler is not None:
            _app.documentActivated.remove(_activated_handler)
    except Exception:
        pass
    _activated_handler = None
    try:
        if _ui:
            palette = _ui.palettes.itemById(PALETTE_ID)
            if palette:
                palette.deleteMe()
            panels = [_ui.allToolbarPanels.itemById(PANEL_ID)]
            workspace = _ui.workspaces.itemById('FusionSolidEnvironment')
            if workspace:
                for tab_id in ('UtilitiesTab', 'ToolsTab', 'SolidTab'):
                    tab = workspace.toolbarTabs.itemById(tab_id)
                    if tab:
                        panels.append(tab.toolbarPanels.itemById(PANEL_ID))
            for panel in panels:
                if not panel:
                    continue
                control = panel.controls.itemById(CMD_ID)
                if control:
                    control.deleteMe()
            command_definition = _ui.commandDefinitions.itemById(CMD_ID)
            if command_definition:
                command_definition.deleteMe()
    except Exception:
        pass
