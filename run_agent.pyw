"""学习守护 · native host 入口（由 pythonw.exe 启动，无控制台窗口）。"""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from agent.main import main

raise SystemExit(main([]))
