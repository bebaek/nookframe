"""Submit one timer activation. No shell expansion, redirects, or credential output."""
import argparse
from datetime import datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
import http.client
import json
import os
from pathlib import Path
import re
import socket
import sys
import time
from urllib.parse import urlsplit


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__('localhost', timeout=10)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def main():
    parser = argparse.ArgumentParser()
    transport = parser.add_mutually_exclusive_group(required=True)
    transport.add_argument('--origin')
    transport.add_argument('--socket')
    parser.add_argument('--name', required=True)
    parser.add_argument('--title-template')
    parser.add_argument('--timezone')
    parser.add_argument('--prompt-file', type=Path, required=True)
    parser.add_argument('--occurrence', default=os.getenv('TRIGGER_TIMER_REALTIME_USEC'))
    args = parser.parse_args()
    if not re.fullmatch(r'[a-zA-Z0-9_-]{1,64}', args.name) or not re.fullmatch(r'[0-9]{1,20}', args.occurrence or ''):
        parser.error('a stable timer name and original occurrence (microseconds) are required')
    origin = urlsplit(args.origin or '')
    if args.origin and (origin.scheme not in ('http', 'https') or not origin.hostname or origin.username or origin.password or origin.query or origin.fragment or origin.path not in ('', '/')):
        parser.error('expected an HTTP(S) origin')
    if origin.scheme == 'http' and origin.hostname not in ('127.0.0.1', 'localhost', '::1'):
        parser.error('HTTPS required off loopback')
    prompt = args.prompt_file.read_text(encoding='utf-8')
    payload = {'prompt': prompt, 'notify': 'on_completion'}
    if args.title_template is not None:
        if not args.timezone:
            parser.error('--title-template requires --timezone')
        try:
            when = datetime.fromtimestamp(int(args.occurrence) // 1_000_000, ZoneInfo(args.timezone))
        except (ValueError, OverflowError, OSError, ZoneInfoNotFoundError):
            parser.error('invalid occurrence or timezone')
        period = 'Morning' if when.hour < 12 else 'Afternoon' if when.hour < 18 else 'Evening'
        title = (args.title_template.replace('{period}', period).replace('{date}', when.strftime('%b %d, %Y'))
                 .replace('{time}', when.strftime('%H:%M')))
        if '{' in title or '}' in title or not title.strip():
            parser.error('expected a title with optional {period}, {date}, {time} placeholders')
        payload['title'] = title
    body = json.dumps(payload, ensure_ascii=False).encode()
    headers = {'Content-Type': 'application/json', 'Idempotency-Key': args.name + ':' + args.occurrence}
    if args.origin:
        headers['Authorization'] = 'Bearer ' + (Path(os.environ['CREDENTIALS_DIRECTORY']) / 'agent-run-token').read_text().strip()
    for attempt in range(3):
        conn = UnixConnection(args.socket) if args.socket else (http.client.HTTPSConnection if origin.scheme == 'https' else http.client.HTTPConnection)(origin.hostname, origin.port, timeout=10)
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
