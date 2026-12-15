import os
import sys
import tempfile

_tmp = tempfile.mkdtemp()
os.environ["DB_PATH"] = os.path.join(_tmp, "test.db")
os.environ["LLM_PROVIDER"] = "mock"
os.environ["ADMIN_PASSWORD"] = "pw"
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
