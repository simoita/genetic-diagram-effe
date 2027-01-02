# -*- coding: utf-8 -*-
# Baricentro STEP - add-in Fusion 360
# Esporta il modello Fusion attivo in STEP e lo carica nel cloud di Baricentro.
# Baricentro importa la macchina da solo (entro circa 10 secondi) e calcola
# massa, peso e baricentro.

import adsk.core
import adsk.fusion

import hashlib
import io
import json
import os
import re
import time
import traceback
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid

ADDIN_DIR = os.path.dirname(os.path.abspath(__file__))
PALETTE_DIR = os.path.join(ADDIN_DIR, 'palette')
ICON_FOLDER = './resources'

DATA_DIR = os.path.join(os.path.expanduser('~'), 'BaricentroStep')
EXPORT_DIR = os.path.join(DATA_DIR, 'exports')
SETTINGS_FILE = os.path.join(DATA_DIR, 'settings.json')
LOG_FILE = os.path.join(DATA_DIR, 'baricentro_step.log')

CMD_ID = 'BaricentroStepSendCmd'
CMD_NAME = 'Baricentro STEP'
PANEL_ID = 'SolidScriptsAddinsPanel'
PALETTE_ID = 'BaricentroStepPalette'
PALETTE_NAME = 'Baricentro STEP'

# Configurazione pubblica del progetto Appwrite di Baricentro.
APPWRITE_ENDPOINT = 'https://fra.cloud.appwrite.io/v1'
APPWRITE_PROJECT = '6b380e09003ca942cd5c'
LOGIN_EMAIL = 'simone@baricentro.local'
DATABASE_ID = 'baricentro'
TABLE_ID = 'machines'
BUCKET_ID = 'baricentro-files'
MAX_STEP_BYTES = 50000000

# Configurazione pubblica del Diagramma Cascata (Supabase, sola lettura):
# serve solo a sapere come si chiama la parte del diagramma collegata a questo
# documento Fusion e a mandare partId e pageId insieme allo STEP.
DIAGRAM_SUPABASE_URL = 'https://siybpiiibtkoolergbcg.supabase.co'
DIAGRAM_SUPABASE_KEY = 'sb_publishable_uWCXM2Uttv-qvcMUUrAmhg_BSAZaKgf'
DIAGRAM_ID = '00000000-0000-0000-0000-000000000000'

DEFAULT_SETTINGS = {
    'password': '',
    'last_name': '',
    'last_sent': '',
    'last_size': 0
}

_app = None
_ui = None
_handlers = []
_settings = {}
_session = None
_last_log = []


# --------------------------------------------------------------------------
# Utilità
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
    if len(_last_log) > 40:
        del _last_log[:-40]
    try:
        print('[Baricentro STEP] {}'.format(text))
    except Exception:
        pass
    try:
        _ensure_dirs()
        with io.open(LOG_FILE, 'a', encoding='utf-8') as handle:
            handle.write('{} {} {}\n'.format(time.strftime('%Y-%m-%d %H:%M:%S'), level, text))
    except Exception:
        pass


def _now_iso():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def _load_settings():
    global _settings
    _ensure_dirs()
    data = dict(DEFAULT_SETTINGS)
    try:
        if os.path.isfile(SETTINGS_FILE):
            with io.open(SETTINGS_FILE, 'r', encoding='utf-8') as handle:
                saved = json.load(handle)
            if isinstance(saved, dict):
                data.update(saved)
    except Exception:
        _log('Impostazioni non leggibili: {}'.format(traceback.format_exc()), 'warn')
    _settings = data


def _save_settings():
    try:
        _ensure_dirs()
        with io.open(SETTINGS_FILE, 'w', encoding='utf-8') as handle:
            handle.write(json.dumps(_settings, ensure_ascii=False, indent=2))
    except Exception:
        _log('Impostazioni non salvate: {}'.format(traceback.format_exc()), 'warn')


# --------------------------------------------------------------------------
# Fusion: modello attivo ed esportazione STEP
# --------------------------------------------------------------------------

def _get_design(required=True):
    design = adsk.fusion.Design.cast(_app.activeProduct) if _app else None
    if not design and required:
        raise RuntimeError('Apri un modello Fusion (Design) prima di inviare lo STEP.')
    return design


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
        info['name'] = str(doc.name or '').strip()
    except Exception:
        pass
    try:
        data_file = doc.dataFile
        if data_file is not None:
            info['id'] = str(data_file.id or '')
            if not info['name']:
                info['name'] = str(data_file.name or '').strip()
    except Exception:
        pass
    return info


def _clean_part_name(raw):
    name = str(raw or '').strip()
    name = re.sub(r'\.(step|stp)$', '', name, flags=re.I).strip()
    name = re.sub(r'\s+', ' ', name)
    return name or 'Parte'


def _export_step(destination):
    design = _get_design()
    manager = design.exportManager
    options = manager.createSTEPExportOptions(destination)
    manager.execute(options)
    if not os.path.isfile(destination) or os.path.getsize(destination) < 20:
        raise RuntimeError('Fusion non ha creato il file STEP: esportazione non riuscita.')
    return destination


# --------------------------------------------------------------------------
# Appwrite: login con password e richieste
# --------------------------------------------------------------------------

class _AuthError(Exception):
    pass


def _login(force=False):
    global _session
    password = str(_settings.get('password') or '')
    if not password:
        raise _AuthError('Inserisci la password di Baricentro e premi Salva.')
    if not force and _session and _session.get('password') == password and _session.get('cookie'):
        return _session['cookie']
    body = json.dumps({'email': LOGIN_EMAIL, 'password': password}).encode('utf-8')
    request = urllib.request.Request(APPWRITE_ENDPOINT + '/account/sessions/email', data=body, method='POST')
    request.add_header('X-Appwrite-Project', APPWRITE_PROJECT)
    request.add_header('Content-Type', 'application/json')
    request.add_header('Accept', 'application/json')
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            cookies = response.headers.get_all('Set-Cookie') or []
            target = 'a_session_' + APPWRITE_PROJECT
            for item in cookies:
                name, _, rest = item.partition('=')
                if name.strip() == target:
                    cookie = target + '=' + rest.split(';', 1)[0]
                    _session = {'password': password, 'cookie': cookie}
                    return cookie
            raise RuntimeError('Accesso Appwrite riuscito ma sessione mancante.')
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            _session = None
            raise _AuthError('Password non corretta.')
        raise RuntimeError('Accesso a Baricentro non riuscito (HTTP {}).'.format(exc.code))
    except urllib.error.URLError as exc:
        raise RuntimeError('Connessione a Baricentro non riuscita: {}'.format(exc.reason))


def _http(method, path, cookie, body=None, headers=None, timeout=180):
    """Ritorna (stato, json_o_testo). Non solleva per HTTPError."""
    data = None
    all_headers = {
        'X-Appwrite-Project': APPWRITE_PROJECT,
        'Cookie': cookie,
        'Accept': 'application/json'
    }
    if headers:
        all_headers.update(headers)
    if body is not None:
        data = json.dumps(body).encode('utf-8')
        all_headers['Content-Type'] = 'application/json'
    request = urllib.request.Request(APPWRITE_ENDPOINT + path, data=data, method=method)
    for name, value in all_headers.items():
        request.add_header(name, value)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode('utf-8')
            status = response.status
    except urllib.error.HTTPError as exc:
        raw = ''
        try:
            raw = exc.read().decode('utf-8')
        except Exception:
            raw = ''
        status = exc.code
    except urllib.error.URLError as exc:
        raise RuntimeError('Connessione a Baricentro non riuscita: {}'.format(exc.reason))
    if status == 401:
        raise _AuthError('Sessione Baricentro scaduta.')
    parsed = {}
    if raw.strip():
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = raw
    if status >= 400:
        detail = parsed.get('message') if isinstance(parsed, dict) else str(parsed)
        if status == 404:
            raise RuntimeError('Baricentro: struttura cloud non trovata. Apri Baricentro e premi Crea struttura e collega.')
        raise RuntimeError('Appwrite HTTP {}: {}'.format(status, detail or 'errore'))
    return status, parsed


def _upload_step(cookie, file_path, file_id, file_name):
    boundary = '----BaricentroStep' + uuid.uuid4().hex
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
    safe_name = re.sub(r'[^A-Za-z0-9._ -]+', '_', str(file_name or 'parte.step')).strip() or 'parte.step'
    parts.append(('--' + boundary + '\r\n').encode('utf-8'))
    parts.append(('Content-Disposition: form-data; name="file"; filename="{}"\r\n'.format(safe_name)).encode('utf-8'))
    parts.append(b'Content-Type: application/step\r\n\r\n')
    parts.append(content)
    parts.append(b'\r\n')
    parts.append(('--' + boundary + '--\r\n').encode('utf-8'))
    body = b''.join(parts)
    path = '/storage/buckets/{}/files'.format(urllib.parse.quote(BUCKET_ID, safe=''))
    request = urllib.request.Request(APPWRITE_ENDPOINT + path, data=body, method='POST')
    request.add_header('X-Appwrite-Project', APPWRITE_PROJECT)
    request.add_header('Cookie', cookie)
    request.add_header('Content-Type', 'multipart/form-data; boundary=' + boundary)
    request.add_header('Accept', 'application/json')
    try:
        with urllib.request.urlopen(request, timeout=180) as response:
            raw = response.read().decode('utf-8')
            return json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as exc:
        if exc.code == 401:
            raise _AuthError('Sessione Baricentro scaduta.')
        detail = ''
        try:
            detail = json.loads(exc.read().decode('utf-8')).get('message') or ''
        except Exception:
            pass
        raise RuntimeError('Caricamento STEP non riuscito (HTTP {}): {}'.format(exc.code, detail or exc.reason))
    except urllib.error.URLError as exc:
        raise RuntimeError('Connessione a Baricentro non riuscita: {}'.format(exc.reason))


def _delete_file(cookie, file_id):
    try:
        path = '/storage/buckets/{}/files/{}'.format(
            urllib.parse.quote(BUCKET_ID, safe=''),
            urllib.parse.quote(file_id, safe='')
        )
        _http('DELETE', path, cookie, timeout=30)
    except Exception:
        pass


def _norm_part(value):
    text = unicodedata.normalize('NFD', str(value or ''))
    text = ''.join(ch for ch in text if unicodedata.category(ch) != 'Mn')
    text = text.strip().lower()
    text = re.sub(r'\.(step|stp)$', '', text)
    return re.sub(r'\s+', ' ', text)


def _diagram_part_name(conn):
    if not isinstance(conn, dict):
        return ''
    if conn.get('fileManual') is True and str(conn.get('manualFile') or '').strip():
        return str(conn.get('manualFile')).strip()
    if conn.get('fileLocked') is True and str(conn.get('lockedFile') or '').strip():
        return str(conn.get('lockedFile')).strip()
    return str(conn.get('file') or '').strip()


def _fetch_diagram_state(timeout=10):
    url = DIAGRAM_SUPABASE_URL + '/rest/v1/diagrams?id=eq.' + DIAGRAM_ID + '&select=state'
    request = urllib.request.Request(url, method='GET')
    request.add_header('apikey', DIAGRAM_SUPABASE_KEY)
    request.add_header('Authorization', 'Bearer ' + DIAGRAM_SUPABASE_KEY)
    request.add_header('Accept', 'application/json')
    with urllib.request.urlopen(request, timeout=timeout) as response:
        rows = json.loads(response.read().decode('utf-8'))
    row = rows[0] if isinstance(rows, list) and rows else None
    state = row.get('state') if isinstance(row, dict) else None
    return state if isinstance(state, dict) else None


def _pt_context(page):
    """Indice di zone e parti di una pagina per riconoscere le copie di passaggio."""
    index = {}
    parts_by_box = {}
    if not isinstance(page, dict):
        return index, parts_by_box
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
    return index, parts_by_box


def _pt_source_from_parts(parts_by_box, box_index, conn, depth=0):
    if not isinstance(conn, dict) or depth > 20:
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
        return _pt_source_from_parts(parts_by_box, box_index, src, depth + 1)
    return src


def _pt_source(page, conn, box_index, parts_by_box):
    """Sorgente di una copia di passaggio (prima modifica di una zona singola)."""
    info = box_index.get(conn.get('targetBoxId'))
    if not info:
        return None
    level = info.get('level')
    box = info.get('box') or {}
    if not isinstance(level, dict) or level.get('singleModification') is not True:
        return None
    first = None
    for candidate in level.get('boxes') or []:
        if not isinstance(candidate, dict):
            continue
        if str(candidate.get('status') or 'todo').strip().lower() == 'failed':
            continue
        first = candidate
        break
    if not first or first.get('id') != box.get('id'):
        return None
    return _pt_source_from_parts(parts_by_box, box_index, conn)


def _owner_conn(page, conn):
    """Tra due parti omonime di una modifica singola vale la copia di passaggio."""
    if not isinstance(page, dict) or not isinstance(conn, dict):
        return conn
    box_index, parts_by_box = _pt_context(page)
    for other in page.get('connections') or []:
        if not isinstance(other, dict) or other.get('disconnected'):
            continue
        if other.get('id') == conn.get('id'):
            continue
        src = _pt_source(page, other, box_index, parts_by_box)
        if src is not None and src.get('id') == conn.get('id'):
            return other
    return conn


def _diagram_link(doc_id, doc_name):
    """Cerca nel Diagramma Cascata la parte collegata a questo documento Fusion."""
    link = {'partId': '', 'pageId': '', 'diagramPart': '', 'fusionName': ''}
    if not doc_id and not doc_name:
        return link
    try:
        state = _fetch_diagram_state()
    except Exception:
        return link
    if not state:
        return link
    doc_id = str(doc_id or '').strip()
    wanted = _norm_part(doc_name)
    by_id = []
    by_name = []
    seen_id = set()
    seen_name = set()
    for page in state.get('pages') or []:
        if not isinstance(page, dict):
            continue
        for conn in page.get('connections') or []:
            if not isinstance(conn, dict) or conn.get('disconnected'):
                continue
            cid = str(conn.get('fusionDocId') or '').strip()
            page_key = str(page.get('id') or '')
            if doc_id and cid and cid == doc_id:
                owner = _owner_conn(page, conn)
                key = page_key + '|' + str(owner.get('id') or '')
                if key not in seen_id:
                    seen_id.add(key)
                    by_id.append({'page': page, 'conn': owner})
            names = set()
            for raw in (
                conn.get('file'),
                conn.get('manualFile') if conn.get('fileManual') is True else '',
                conn.get('lockedFile') if conn.get('fileLocked') is True else '',
                conn.get('fusionName'),
            ):
                normalized = _norm_part(raw)
                if normalized:
                    names.add(normalized)
            if wanted and wanted in names:
                owner = _owner_conn(page, conn)
                key = page_key + '|' + str(owner.get('id') or '')
                if key not in seen_name:
                    seen_name.add(key)
                    by_name.append({'page': page, 'conn': owner})
        if doc_id and by_id:
            break
    entry = by_id[0] if by_id else (by_name[0] if len(by_name) == 1 else None)
    if not entry:
        return link
    conn = entry['conn']
    part = _diagram_part_name(conn) or str(doc_name or '').strip()
    return {
        'partId': str(conn.get('id') or ''),
        'pageId': str(entry['page'].get('id') or ''),
        'diagramPart': part,
        'fusionName': str(conn.get('fusionName') or '').strip(),
    }


def _create_row(cookie, row_id, file_id, step_name, sha, size, part_name, doc_name, doc_id, notes,
                part_id='', page_id='', fusion_name=''):
    now = _now_iso()
    diagram_part = part_name
    meta = {
        'id': row_id,
        'name': part_name,
        'fileName': step_name,
        'fileSize': size,
        'source': 'fusion',
        'category': 'stem',
        'hidden': False,
        'notes': notes,
        'partId': part_id or '',
        'pageId': page_id or '',
        'diagramPart': diagram_part,
        'fusionDocId': doc_id or '',
        'fusionName': fusion_name or doc_name,
        'stem': {},
        'aero': None,
        'assignments': {}
    }
    data = {
        'key': row_id,
        'name': part_name,
        'source': 'fusion',
        'status': 'inbox',
        'partId': part_id or '',
        'pageId': page_id or '',
        'stepFileId': file_id,
        'stepName': step_name,
        'stepSha': sha,
        'fusionDocId': doc_id or '',
        'fusionName': fusion_name or doc_name,
        'meta': json.dumps(meta, ensure_ascii=False),
        'createdAt': now,
        'updatedAt': now
    }
    path = '/tablesdb/{}/tables/{}/rows'.format(
        urllib.parse.quote(DATABASE_ID, safe=''),
        urllib.parse.quote(TABLE_ID, safe='')
    )
    _http('POST', path, cookie, {'rowId': row_id, 'data': data})


def _find_machine(cookie, doc_id, part_id=''):
    """Cerca una macchina già presente in Baricentro per documento Fusion o parte."""
    for attribute, value in (('fusionDocId', doc_id), ('partId', part_id)):
        if not value:
            continue
        query = urllib.parse.quote(json.dumps({'method': 'equal', 'attribute': attribute, 'values': [value]}), safe='')
        path = '/tablesdb/{}/tables/{}/rows?queries%5B%5D={}'.format(
            urllib.parse.quote(DATABASE_ID, safe=''),
            urllib.parse.quote(TABLE_ID, safe=''),
            query,
        )
        _status, parsed = _http('GET', path, cookie)
        rows = parsed.get('rows') if isinstance(parsed, dict) else []
        rows = rows if isinstance(rows, list) else []
        fusion_rows = [r for r in rows if isinstance(r, dict) and str(r.get('source') or '') == 'fusion']
        if fusion_rows:
            return fusion_rows[0]
        if rows and attribute == 'partId':
            return rows[0]
    return None


def _send_step(name_override=''):
    """Esporta il modello attivo e lo carica in Baricentro. Ritorna un riepilogo."""
    design = _get_design()
    doc = _active_document()
    info = _document_info(doc)
    doc_name = info.get('name') or 'Parte'
    link = _diagram_link(info.get('id') or '', doc_name)
    part_name = _clean_part_name(name_override or link.get('diagramPart') or doc_name)
    part_id = link.get('partId') or ''
    page_id = link.get('pageId') or ''
    fusion_name = doc_name or link.get('fusionName') or ''
    if part_id:
        _log('Parte del diagramma: {}'.format(part_name))
    _ensure_dirs()
    export_path = os.path.join(EXPORT_DIR, 'baricentro_{}.step'.format(time.strftime('%Y%m%d_%H%M%S')))
    _log('Esporto STEP: {}'.format(part_name))
    _export_step(export_path)
    try:
        size = os.path.getsize(export_path)
        if size > MAX_STEP_BYTES:
            raise RuntimeError('Lo STEP supera 50 MB (limite Appwrite Free): {:.1f} MB.'.format(size / 1000000.0))
        with io.open(export_path, 'rb') as handle:
            sha = hashlib.sha256(handle.read()).hexdigest()
        step_name = part_name if re.search(r'\.(step|stp)$', part_name, re.I) else (part_name + '.step')
        notes = 'Importata da Fusion 360'
        if doc_name and doc_name != part_name:
            notes += ' · ' + doc_name
        last_error = None
        updated = False
        final_name = part_name
        for attempt in range(2):
            cookie = _login(force=(attempt > 0))
            stamp = uuid.uuid4().hex[:24]
            step_file_id = 'step-' + stamp
            row_id = 'fusion-' + stamp
            uploaded = False
            try:
                existing = _find_machine(cookie, info.get('id') or '', part_id)
                if existing and existing.get('$id'):
                    # Macchina già in Baricentro: si aggiorna quella riga con il nuovo STEP.
                    row_id = str(existing.get('$id'))
                    _upload_step(cookie, export_path, step_file_id, step_name)
                    uploaded = True
                    meta = existing.get('meta')
                    if isinstance(meta, str):
                        try:
                            meta = json.loads(meta)
                        except Exception:
                            meta = {}
                    if not isinstance(meta, dict):
                        meta = {}
                    meta.update({
                        'id': row_id,
                        'fileName': step_name,
                        'fileSize': size,
                        'source': 'fusion',
                        'fusionDocId': info.get('id') or meta.get('fusionDocId') or '',
                        'fusionName': fusion_name or doc_name,
                    })
                    if part_id:
                        meta['partId'] = part_id
                    if page_id:
                        meta['pageId'] = page_id
                    if part_name and not meta.get('diagramPart'):
                        meta['diagramPart'] = part_name
                    data = {
                        'stepFileId': step_file_id,
                        'stepName': step_name,
                        'stepSha': sha,
                        'status': 'update',
                        'partId': part_id or existing.get('partId') or '',
                        'pageId': page_id or existing.get('pageId') or '',
                        'fusionDocId': info.get('id') or existing.get('fusionDocId') or '',
                        'fusionName': fusion_name or doc_name,
                        'meta': json.dumps(meta, ensure_ascii=False),
                        'updatedAt': _now_iso(),
                    }
                    path = '/tablesdb/{}/tables/{}/rows/{}'.format(
                        urllib.parse.quote(DATABASE_ID, safe=''),
                        urllib.parse.quote(TABLE_ID, safe=''),
                        urllib.parse.quote(row_id, safe=''),
                    )
                    _http('PATCH', path, cookie, {'data': data})
                    uploaded = False
                    old_step = str(existing.get('stepFileId') or '')
                    if old_step and old_step != step_file_id:
                        _delete_file(cookie, old_step)
                    final_name = str(existing.get('name') or part_name)
                    updated = True
                    last_error = None
                    break
                _upload_step(cookie, export_path, step_file_id, step_name)
                uploaded = True
                _create_row(cookie, row_id, step_file_id, step_name, sha, size,
                            part_name, doc_name, info.get('id') or '', notes,
                            part_id, page_id, fusion_name)
                last_error = None
                break
            except _AuthError as exc:
                last_error = exc
                if uploaded:
                    _delete_file(cookie, step_file_id)
                continue
            except Exception:
                if uploaded:
                    _delete_file(cookie, step_file_id)
                raise
        if last_error is not None:
            raise last_error
        _settings['last_sent'] = _now_iso()
        _settings['last_name'] = final_name
        _settings['last_size'] = size
        _save_settings()
        if updated:
            _log('STEP aggiornato in Baricentro: {} ({} KB)'.format(final_name, max(1, int(round(size / 1024.0)))))
        else:
            _log('STEP inviato a Baricentro: {} ({} KB)'.format(final_name, max(1, int(round(size / 1024.0)))))
        return {'name': final_name, 'size': size, 'rowId': row_id, 'updated': updated}
    finally:
        try:
            if os.path.isfile(export_path):
                os.remove(export_path)
        except Exception:
            pass


# --------------------------------------------------------------------------
# Stato per la palette
# --------------------------------------------------------------------------

def _ui_state():
    design = _get_design(required=False)
    doc = _active_document()
    info = _document_info(doc)
    return {
        'hasDesign': bool(design),
        'docName': info.get('name') or '',
        'configured': bool(str(_settings.get('password') or '')),
        'lastName': str(_settings.get('last_name') or ''),
        'lastSent': str(_settings.get('last_sent') or ''),
        'lastSize': int(_settings.get('last_size') or 0),
        'messages': list(reversed(_last_log[-10:]))
    }


def _send_state(extra=None):
    payload = {}
    try:
        payload = _ui_state()
    except Exception:
        payload = {'hasDesign': False, 'docName': '', 'configured': False, 'messages': []}
    if isinstance(extra, dict):
        payload.update(extra)
    try:
        palette = _ui.palettes.itemById(PALETTE_ID) if _ui else None
        if palette:
            palette.sendInfoToHTML('state', json.dumps(payload, ensure_ascii=False))
    except Exception:
        pass


def _handle_action(action, payload):
    global _session
    if action == 'savePassword':
        password = str(payload.get('password') or '').strip()
        if not password:
            raise RuntimeError('Scrivi la password di Baricentro.')
        _settings['password'] = password
        _save_settings()
        _session = None
        _log('Password salvata su questo PC.')
        return {'flash': {'level': 'ok', 'text': 'Password salvata su questo PC.'}}
    if action == 'send':
        password = str(payload.get('password') or '').strip()
        if password:
            _settings['password'] = password
            _save_settings()
        result = _send_step(str(payload.get('name') or '').strip())
        kb = max(1, int(round(result['size'] / 1024.0)))
        if result.get('updated'):
            _log('Fatto: {} aggiornata in Baricentro.'.format(result['name']))
            return {'flash': {'level': 'ok', 'text': 'STEP aggiornato: {} ({} KB). Baricentro lo applica subito.'.format(
                result['name'], kb)}}
        _log('Fatto: {} è in Baricentro.'.format(result['name']))
        return {'flash': {'level': 'ok', 'text': 'STEP inviato: {} ({} KB). Baricentro lo importa subito.'.format(
            result['name'], kb)}}
    if action == 'clearLast':
        _settings['last_name'] = ''
        _settings['last_sent'] = ''
        _settings['last_size'] = 0
        _save_settings()
        return {}
    return {}


# --------------------------------------------------------------------------
# Palette ed eventi
# --------------------------------------------------------------------------

class _HtmlHandler(adsk.core.HTMLEventHandler):
    def __init__(self):
        super().__init__()

    def notify(self, args):
        try:
            html_args = adsk.core.HTMLEventArgs.cast(args)
            action = html_args.action or ''
            if action == 'response' or not action:
                return
            payload = {}
            if html_args.data:
                try:
                    payload = json.loads(html_args.data)
                except Exception:
                    payload = {}
            extra = _handle_action(action, payload)
            if not isinstance(extra, dict):
                extra = {}
        except Exception as exc:
            error_text = traceback.format_exc()
            _log(error_text, 'error')
            extra = {'flash': {'level': 'error', 'text': str(exc)}}
        _send_state(extra)


class _ShowCommandExecuteHandler(adsk.core.CommandEventHandler):
    def __init__(self):
        super().__init__()

    def notify(self, args):
        try:
            _show_palette()
        except Exception:
            if _ui:
                _ui.messageBox('Baricentro STEP:\n{}'.format(traceback.format_exc()))


class _ShowCommandCreatedHandler(adsk.core.CommandCreatedEventHandler):
    def __init__(self):
        super().__init__()

    def notify(self, args):
        try:
            on_execute = _ShowCommandExecuteHandler()
            args.command.execute.add(on_execute)
            _handlers.append(on_execute)
        except Exception:
            if _ui:
                _ui.messageBox('Baricentro STEP:\n{}'.format(traceback.format_exc()))


def _show_palette():
    html_path = os.path.join(PALETTE_DIR, 'index.html')
    if not os.path.isfile(html_path):
        raise RuntimeError('File palette mancante: {}'.format(html_path))
    palette = _ui.palettes.itemById(PALETTE_ID)
    if not palette:
        palette = _ui.palettes.add(PALETTE_ID, PALETTE_NAME, 'palette/index.html', True, True, True, 360, 560, True)
        try:
            palette.dockingState = adsk.core.PaletteDockingStates.PaletteDockStateRight
        except Exception:
            pass
        on_html = _HtmlHandler()
        palette.incomingFromHTML.add(on_html)
        _handlers.append(on_html)
    palette.isVisible = True


# --------------------------------------------------------------------------
# Start / stop
# --------------------------------------------------------------------------

def run(context):
    global _app, _ui, _session
    try:
        _app = adsk.core.Application.get()
        _ui = _app.userInterface
        _session = None
        _load_settings()

        command_definition = _ui.commandDefinitions.itemById(CMD_ID)
        if not command_definition:
            command_definition = _ui.commandDefinitions.addButtonDefinition(
                CMD_ID, CMD_NAME,
                'Esporta il modello Fusion attivo in STEP e lo invia a Baricentro.',
                ICON_FOLDER
            )
            on_created = _ShowCommandCreatedHandler()
            command_definition.commandCreated.add(on_created)
            _handlers.append(on_created)

        panel = _ui.allToolbarPanels.itemById(PANEL_ID)
        if panel and not panel.controls.itemById(CMD_ID):
            panel.controls.addCommand(command_definition)

        _log('Baricentro STEP avviato. Clicca "Baricentro STEP" nel pannello Script e Add-in.')
    except Exception:
        if _ui:
            _ui.messageBox('Baricentro STEP non avviato:\n{}'.format(traceback.format_exc()))


def stop(context):
    try:
        if _ui:
            palette = _ui.palettes.itemById(PALETTE_ID)
            if palette:
                palette.deleteMe()
            panel = _ui.allToolbarPanels.itemById(PANEL_ID)
            if panel:
                control = panel.controls.itemById(CMD_ID)
                if control:
                    control.deleteMe()
            command_definition = _ui.commandDefinitions.itemById(CMD_ID)
            if command_definition:
                command_definition.deleteMe()
    except Exception:
        pass
