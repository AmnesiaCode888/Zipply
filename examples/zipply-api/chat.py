import os
import sys
import json
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError


def ask(prompt):
    key = os.getenv("ZIPPLY_API_KEY")
    if not key:
        raise ValueError("Set ZIPPLY_API_KEY in your environment.")
    payload = {
        "model": os.getenv("ZIPPLY_MODEL") or "glm-5.3-flash",
        "messages": [{"role": "user", "content": prompt}],
    }
    request = Request(
        "https://zipply.my/v1/chat/completions",
        data=json.dumps(payload).encode(),
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    with urlopen(request, timeout=90) as response:
        return json.load(response)["choices"][0]["message"]["content"]


if __name__ == "__main__":
    try:
        print(ask(" ".join(sys.argv[1:]) or "Write a JavaScript test for an empty name."))
    except HTTPError as error:
        sys.exit(f"Zipply API HTTP {error.code}")
    except (URLError, TimeoutError, KeyError, IndexError, TypeError, ValueError) as error:
        sys.exit(f"Request failed ({type(error).__name__}). Check ZIPPLY_API_KEY and ZIPPLY_MODEL.")
