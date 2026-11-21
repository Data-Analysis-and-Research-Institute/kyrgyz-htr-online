"""Export collected handwriting from Firestore into dataset format.

Needs the Firebase Admin SDK and a service-account key (Firebase console -> Project settings ->
Service accounts -> Generate new private key; keep it secret, never commit it):
    pip install firebase-admin
    python webapp/tools/export_firebase.py --key path/to/service-account.json --out collected/

Resumable and incremental (see the notes above sync()); --offline rebuilds the CSV files without
reading Firestore.

Output:
    collected/images/<doc_id>.png      the rendered word (white background, cropped to the ink)
    collected/strokes/<doc_id>.json    raw strokes: [[x, y, t_ms, pressure, width], ...] per stroke + brush
    collected/labels.csv               id, file, text, prompt_id, ..., review_status, final_text, n_reviews, verdicts
    collected/writers.csv              pseudonymous writer id (Firebase uid) + optional answers from the consent form
The `profiles` collection (Google name + e-mail) is deliberately NOT exported: it must never be released.
Split by writer (not by image) when you train: samples of one writer must stay in one split.
"""
import argparse
import base64
import csv
import json
import os
import re
import sys
from datetime import datetime
from collections import Counter, defaultdict


def norm(t):
    return re.sub(r'[^\w\- ]', '', (t or '').upper()).strip()


def final_label(row, revs):
    """Status from validator votes (one vote per validator; a decision needs >= 2 agreeing votes that are
    also a majority). Mirrored in js/validate.js (voteStatus).
    unreviewed    no vote yet
    excluded_pii  any vote flagged personal information (privacy first: one flag is enough)
    pending       one vote so far
    accepted      >= 2 'correct' votes, or >= 2 'wrong_label' votes agreeing on the corrected text
    rejected      >= 2 'illegible' / 'not_kyrgyz' votes
    disputed      >= 2 votes but no agreement yet (stays in the validation queue for more votes)"""
    v = Counter(r.get('verdict') for r in revs)
    fixes = Counter(norm(r.get('corrected_text')) for r in revs if r.get('verdict') == 'wrong_label')
    n = len(revs)
    base = dict(n_reviews=n, verdicts=';'.join(f'{k}:{c}' for k, c in sorted(v.items())))
    if not revs:
        return dict(base, review_status='unreviewed', final_text='')
    if v['personal_info']:
        return dict(base, review_status='excluded_pii', final_text='')
    if n < 2:
        return dict(base, review_status='pending', final_text='')
    if v['correct'] >= 2 and v['correct'] > n / 2:
        return dict(base, review_status='accepted', final_text=row.get('text', ''))
    if fixes:
        key, k = fixes.most_common(1)[0]
        if k >= 2 and k > n / 2:
            fixed = next(r['corrected_text'] for r in revs if norm(r.get('corrected_text')) == key)
            return dict(base, review_status='accepted', final_text=fixed)
    bad = v['illegible'] + v['not_kyrgyz']
    if bad >= 2 and bad > n / 2:
        return dict(base, review_status='rejected', final_text='')
    return dict(base, review_status='disputed', final_text='')


# ---- incremental download ----------------------------------------------------------------------
# Firestore's free plan allows 50,000 document reads per day. The export therefore keeps a local copy and a cursor
# per collection in <out>/raw/: a run continues where the last one stopped (quota error or Ctrl+C) and, once a
# collection has been read completely, later runs fetch only documents newer than the newest one already saved.
PAGE = 300
TIME_FIELD = {'submissions': 'created_at', 'reviews': 'created_at', 'consents': 'agreed_at'}


def plain(v):
    """Firestore value -> JSON-safe value (timestamps as ISO strings)."""
    if hasattr(v, 'isoformat'):
        return v.isoformat()
    if isinstance(v, dict):
        return {k: plain(x) for k, x in v.items()}
    if isinstance(v, list):
        return [plain(x) for x in v]
    return v


def save_submission(out, doc_id, s):
    png = s.pop('png', '') or ''
    if png.startswith('data:image/png;base64,'):
        with open(os.path.join(out, 'images', doc_id + '.png'), 'wb') as f:
            f.write(base64.b64decode(png.split(',', 1)[1]))
    with open(os.path.join(out, 'strokes', doc_id + '.json'), 'w', encoding='utf-8') as f:
        f.write(s.pop('strokes', '') or '{}')
    s['has_png'] = bool(png)
    return s


def sync(db, firestore, out, col):
    """Download new documents of one collection into <out>/raw/<col>/<id>.json. Returns (new docs, finished)."""
    from google.api_core import exceptions as gex
    raw = os.path.join(out, 'raw', col)
    os.makedirs(raw, exist_ok=True)
    state_file = os.path.join(out, 'raw', col + '.state.json')
    state = json.load(open(state_file, encoding='utf-8')) if os.path.exists(state_file) else {}
    tf = TIME_FIELD[col]
    n = 0
    try:
        while True:
            if not state.get('complete'):            # first full pass: by document id, resumable
                q = db.collection(col).order_by('__name__').limit(PAGE)
                if state.get('last_id'):
                    q = q.start_after({'__name__': db.collection(col).document(state['last_id'])})
            else:                                    # afterwards: only documents newer than the newest saved
                q = db.collection(col).order_by(tf).limit(PAGE)
                if state.get('max_time'):
                    q = q.where(filter=firestore.FieldFilter(tf, '>', datetime.fromisoformat(state['max_time'])))
            got = 0
            for d in q.stream():                     # saved one by one: a quota stop mid-page loses nothing
                got += 1
                s = d.to_dict()
                if col == 'submissions':
                    s = save_submission(out, d.id, s)
                s = plain(s)
                with open(os.path.join(raw, d.id + '.json'), 'w', encoding='utf-8') as f:
                    json.dump(s, f, ensure_ascii=False)
                if s.get(tf) and s[tf] > state.get('max_time', ''):
                    state['max_time'] = s[tf]
                if not state.get('complete'):
                    state['last_id'] = d.id
                n += 1
            json.dump(state, open(state_file, 'w', encoding='utf-8'))
            if got and n % 3000 < got:
                print(f'  {col}: {n} new so far', flush=True)
            if got < PAGE:
                state['complete'] = True
                json.dump(state, open(state_file, 'w', encoding='utf-8'))
                return n, True
    except (gex.ResourceExhausted, KeyboardInterrupt) as e:
        json.dump(state, open(state_file, 'w', encoding='utf-8'))
        print(f'  {col}: stopped after {n} new documents ({type(e).__name__}); the next run continues from here')
        return n, False


def load_raw(out, col):
    raw = os.path.join(out, 'raw', col)
    if not os.path.isdir(raw):
        return {}
    return {f[:-5]: json.load(open(os.path.join(raw, f), encoding='utf-8'))
            for f in os.listdir(raw) if f.endswith('.json')}


def build(out):
    """labels.csv and writers.csv from the local copy (no Firestore reads)."""
    subs, revs_raw, consents = load_raw(out, 'submissions'), load_raw(out, 'reviews'), load_raw(out, 'consents')
    reviews = defaultdict(list)
    for r in revs_raw.values():
        reviews[r.get('submission_id')].append(r)
    rows = []
    for doc_id, s in subs.items():
        if not s.get('has_png'):
            continue
        brush = s.get('brush') or {}
        row = dict(id=doc_id, file=f'images/{doc_id}.png', text=s.get('text', ''),
                   prompt_id=s.get('prompt_id', ''), prompt_text=s.get('prompt_text', ''),
                   text_changed=s.get('text_changed', False), writer_id=s.get('writer_id', ''),
                   session_id=s.get('session_id', ''), category=s.get('category', ''),
                   brush=brush.get('preset', ''), brush_color=brush.get('color', ''),
                   pointer=s.get('pointer_type', ''), input_device=s.get('input_device', ''),
                   short_only=s.get('short_only', ''), model_reading=s.get('model_reading') or '',
                   model_prob=s.get('model_prob') or '', width=s.get('image_w', ''), height=s.get('image_h', ''),
                   consent_version=s.get('consent_version', ''), created_at=s.get('created_at') or '')
        row.update(final_label(row, reviews.get(doc_id, [])))
        rows.append(row)
    rows.sort(key=lambda r: r['created_at'])
    with open(os.path.join(out, 'labels.csv'), 'w', newline='', encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]) if rows else ['id'])
        w.writeheader()
        w.writerows(rows)
    writers = [dict(writer_id=k, **{a: b for a, b in v.items() if a != 'agreed_at'}) for k, v in consents.items()]
    with open(os.path.join(out, 'writers.csv'), 'w', newline='', encoding='utf-8') as f:
        keys = ['writer_id'] + sorted({k for r in writers for k in r} - {'writer_id'})
        w = csv.DictWriter(f, fieldnames=keys)
        w.writeheader()
        w.writerows(writers)
    status = Counter(r['review_status'] for r in rows)
    print(f'labels.csv: {len(rows)} samples from {len({r["writer_id"] for r in rows})} writers; '
          f'{len(revs_raw)} votes; {len(writers)} consent records; status {dict(status)}')


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--key', help='service-account JSON file (not needed with --offline)')
    ap.add_argument('--out', default='collected')
    ap.add_argument('--offline', action='store_true', help='only rebuild the CSV files from the local copy')
    args = ap.parse_args()
    for d in ('images', 'strokes', 'raw'):
        os.makedirs(os.path.join(args.out, d), exist_ok=True)
    finished = True
    if not args.offline:
        if not args.key:
            ap.error('--key is required (or use --offline)')
        import firebase_admin
        from firebase_admin import credentials, firestore
        firebase_admin.initialize_app(credentials.Certificate(args.key))
        db = firestore.client()
        for col in ('submissions', 'reviews', 'consents'):
            n, done = sync(db, firestore, args.out, col)
            print(f'{col}: {n} new documents' + ('' if done else ' (incomplete)'))
            if not done:
                finished = False
                break                                  # quota used up: the other collections wait for the next run
    build(args.out)
    if not finished:
        print('Not everything was downloaded (daily read quota). Run the same command again after the quota resets '
              '(midnight Pacific time); it continues where it stopped.')
        sys.exit(2)


if __name__ == '__main__':
    main()
