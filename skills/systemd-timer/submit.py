"""Submit one timer activation. No shell expansion, redirects, or credential output."""
import argparse
import http.client
import json
import os
from pathlib import Path
import re
import sys
import time
from urllib.parse import urlsplit


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--origin', required=True)
    parser.add_argument('--name', required=True)
    parser.add_argument('--prompt-file', type=Path, required=True)
    parser.add_argument('--occurrence', default=os.getenv('TRIGGER_TIMER_REALTIME_USEC'))
    args = parser.parse_args()
    if not re.fullmatch(r'[a-zA-Z0-9_-]{1,64}', args.name) or not re.fullmatch(r'[0-9]{1,20}', args.occurrence or ''):
        parser.error('a stable timer name and original occurrence (microseconds) are required')
    origin = urlsplit(args.origin)
    if origin.scheme not in ('http', 'https') or not origin.hostname or origin.username or origin.password or origin.query or origin.fragment or origin.path not in ('', '/'):
        parser.error('expected an HTTP(S) origin')
    if origin.scheme == 'http' and origin.hostname not in ('127.0.0.1', 'localhost', '::1'):
        parser.error('HTTPS required off loopback')
    token = (Path(os.environ['CREDENTIALS_DIRECTORY']) / 'agent-run-token').read_text().strip()
    prompt = args.prompt_file.read_text(encoding='utf-8')
    body = json.dumps({'prompt': prompt, 'notify': 'on_completion'}, ensure_ascii=False).encode()
    headers = {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'Idempotency-Key': args.name + ':' + args.occurrence}
    for attempt in range(3):
        conn = (http.client.HTTPSConnection if origin.scheme == 'https' else http.client.HTTPConnection)(origin.hostname, origin.port, timeout=10)
        try:
            conn.request('POST', '/api/agent-runs', body, headers)
            response = conn.getresponse()
            if response.status == 202:
                run = json.loads(response.read(4096))
                print('Accepted run:', run['run_id'])
                return
            if response.status not in (429, 502, 503, 504):
                sys.exit('Submission rejected: HTTP ' + str(response.status))
        except (OSError, http.client.HTTPException):
            pass
        finally:
            conn.close()
        if attempt < 2:
            time.sleep(2 ** attempt)
    sys.exit('Submission unconfirmed. Inspect or retry with the same occurrence, never a new key.')


if __name__ == '__main__':
    main()
