"""spots.enc.json の暗号化・復号（index.html と同じ方式: PBKDF2-SHA256 + AES-256-GCM）

使い方:
  python3 tools/crypt.py encrypt spots.json spots.enc.json   # 合言葉を聞かれる
  python3 tools/crypt.py decrypt spots.enc.json spots.json
合言葉は環境変数 NEARBY_PASS でも渡せます。
"""
import base64, getpass, json, os, sys
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives import hashes

ITER = 310_000


def key(passphrase: str, salt: bytes, iterations: int) -> bytes:
    kdf = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt, iterations=iterations)
    return kdf.derive(passphrase.encode("utf-8"))


def encrypt(obj, passphrase: str) -> dict:
    salt, iv = os.urandom(16), os.urandom(12)
    data = AESGCM(key(passphrase, salt, ITER)).encrypt(iv, json.dumps(obj, ensure_ascii=False).encode("utf-8"), None)
    b = lambda x: base64.b64encode(x).decode()
    return {"v": 1, "kdf": "PBKDF2-SHA256", "iter": ITER, "salt": b(salt), "iv": b(iv), "data": b(data)}


def decrypt(box: dict, passphrase: str):
    d = base64.b64decode
    k = key(passphrase, d(box["salt"]), box["iter"])
    return json.loads(AESGCM(k).decrypt(d(box["iv"]), d(box["data"]), None))


if __name__ == "__main__":
    if len(sys.argv) != 4 or sys.argv[1] not in ("encrypt", "decrypt"):
        sys.exit(__doc__)
    cmd, src, dst = sys.argv[1:]
    pw = os.environ.get("NEARBY_PASS") or getpass.getpass("合言葉: ")
    with open(src, encoding="utf-8") as f:
        obj = json.load(f)
    out = encrypt(obj, pw) if cmd == "encrypt" else decrypt(obj, pw)
    with open(dst, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=None if cmd == "encrypt" else 1)
    print(f"{cmd}: {src} -> {dst}")
