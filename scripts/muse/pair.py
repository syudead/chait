"""chait を Muse アプリに登録し、その内容を chait のサーバーに渡す。pair.ps1 が起動する。

  pair.py <chait の URL>

Bluetooth は、標準入出力の先の pair.ps1（bridge.ps1）が受け持つ。登録の手順は Muse Gadget SDK がそのまま行う。
標準入力の最初の2行は、SDK トークンと chait の OWNER_TOKEN。どちらも画面や引数には出さない。
"""
import json
import os
import ssl
import sys
import tempfile
import threading
import time
import types
import urllib.error
import urllib.request


def prepare_windows():
    """Linux 用の SDK が使う機能を補う。この登録は1つのプロセスだけで行うので、ファイルのロックは要らない。"""
    sys.modules["fcntl"] = types.SimpleNamespace(flock=lambda *_: None, LOCK_SH=1, LOCK_EX=2, LOCK_NB=4, LOCK_UN=8)
    sys.modules["pwd"] = types.SimpleNamespace()
    os.O_NOFOLLOW = os.O_NONBLOCK = os.O_BINARY

    import certifi
    from musegadget import config, tls

    config._sync_dir = lambda directory: None       # Windows ではフォルダを同期できない
    # Windows の証明書には、SDK が危険とみなして拒むものが含まれうるので、certifi のものだけを使う
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cafile=certifi.where())
    tls.client_context = lambda: context


class BridgeServer:
    """SDK の BleServer の代わり。Bluetooth でやり取りする中身を、行ごとの16進で pair.ps1 と受け渡しする。

    pair.ps1 へ: name <名前> / tx <16進> / disconnect。pair.ps1 から: rx <16進> / mtu <数> / gone。
    中身は SDK が端末とアプリの間で暗号化しているので、pair.ps1 には読めない。
    """

    out = None

    def __init__(self, local_name, on_write, on_disconnect):
        self._name, self._on_write, self._on_disconnect = local_name, on_write, on_disconnect
        self._mtu = 23
        self._lock = threading.Lock()
        self._stopped = threading.Event()

    def _say(self, text):
        with self._lock:
            print(text, file=self.out, flush=True)

    def mtu(self):
        return self._mtu

    def send_packets(self, packets):
        for packet in packets:
            self._say("tx " + packet.hex())

    def disconnect(self, delay):
        timer = threading.Timer(delay, self._say, ["disconnect"])
        timer.daemon = True
        timer.start()

    def open(self):
        pass

    def _read(self):
        for line in sys.stdin:
            kind, _, value = line.strip().partition(" ")
            if kind == "rx":
                self._on_write(bytes.fromhex(value))
            elif kind == "mtu":
                self._mtu = int(value)
            elif kind == "gone":
                self._mtu = 23
                self._on_disconnect()
        self.stop()

    def run(self):
        self._say("name " + self._name)
        threading.Thread(target=self._read, daemon=True).start()
        self._stopped.wait()

    def stop(self):
        self._stopped.set()


class Chait:
    def __init__(self, url, owner_token):
        self._url = url.rstrip("/")
        with self._post("/login", {"token": owner_token}) as response:
            self._cookie = response.headers["Set-Cookie"].split(";")[0]

    def _post(self, path, body, cookie=""):
        from musegadget import tls

        request = urllib.request.Request(self._url + path, json.dumps(body).encode(), {
            "Content-Type": "application/json", "User-Agent": "chait-pair", **({"Cookie": cookie} if cookie else {})})
        return urllib.request.urlopen(request, timeout=60, context=tls.client_context())

    def save(self, pairing):
        for attempt in range(3):
            try:
                self._post("/api/v1/muse", pairing, self._cookie).close()
                return
            except urllib.error.HTTPError as error:
                raise SystemExit(f"chait が登録を受け付けませんでした: HTTP {error.code} {error.read(500).decode(errors='replace')}")
            except OSError as error:
                print(f"chait につながりません: {error}", file=sys.stderr)
                if attempt == 2:
                    raise SystemExit(1)
                time.sleep(3)


def main():
    out, sys.stdout = sys.stdout, sys.stderr
    sdk_token = sys.stdin.readline().strip().lstrip("\ufeff")
    owner_token = sys.stdin.readline().strip()
    if os.name == "nt":
        prepare_windows()
    try:
        chait = Chait(sys.argv[1], owner_token)      # 先に確かめる。登録してから渡せないと、やり直しになるので
    except urllib.error.HTTPError as error:
        raise SystemExit(f"chait にログインできません: HTTP {error.code}")

    from musegadget import config
    from musegadget.pair import PairOutcome, pair

    BridgeServer.out = out
    sys.modules["musegadget.ble_server"] = types.SimpleNamespace(BleServer=BridgeServer)
    with tempfile.TemporaryDirectory() as state:
        os.environ[config.STATE_DIR_ENV] = state
        os.environ[config.SDK_TOKEN_ENV] = sdk_token
        result = pair(on_open=lambda window: None)
        if result.outcome is PairOutcome.PAIRED:
            saved = config.load_json(config.PAIRING_FILE)
            chait.save({"nodeId": saved["node_id"], "sdkToken": sdk_token, "refreshToken": saved["refresh_token"],
                        **({"vmId": saved["preferred_vm_id"]} if saved.get("preferred_vm_id") else {})})
    print("result " + result.outcome.value, file=out, flush=True)
    return 0 if result.outcome is PairOutcome.PAIRED else 1


if __name__ == "__main__":
    sys.exit(main())
