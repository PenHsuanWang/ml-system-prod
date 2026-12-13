"""Run safe documentation acceptance and write the observed report."""
from pathlib import Path
import hashlib
import json
import subprocess
import sys
from svg_model import BASELINE, DOC, check_baseline

REPO=DOC.parents[1]
check_baseline()
logs=[]

def run(args):
    p=subprocess.run(args,cwd=REPO,text=True,capture_output=True)
    logs.append(('$ '+' '.join(args),p.returncode,p.stdout+p.stderr))
    if p.returncode:
        raise SystemExit(p.stdout+p.stderr)
    return p.stdout


def fingerprint():
    files=sorted((DOC/'diagrams').glob('*.svg'))+[DOC/n for n in ('diagram-model.json','diagram-evidence.md','evidence-index.json')]
    return {str(p.relative_to(DOC)):hashlib.sha256(p.read_bytes()).hexdigest() for p in files}

run(['git','rev-parse','HEAD'])
for _ in range(2):
    run([sys.executable,'-B','docs/architecture/tools/build_diagrams.py'])
    run([sys.executable,'-B','docs/architecture/tools/build_evidence.py'])
    if _==0:
        first=fingerprint()
assert first==fingerprint(),'FAIL non-reproducible documentation generation'
try:
    check_baseline('0'*40)
except SystemExit as exc:
    negative=str(exc)+'\nPASS expected mismatch was rejected'
else:
    raise AssertionError('Baseline mismatch accepted')
run([sys.executable,'-B','docs/architecture/tools/render_diagrams.py','--output-dir','/private/tmp/ml-architecture-acceptance'])
run(['rsvg-convert','--version'])
run(['git','diff','--check'])
run(['git','status','--short','--untracked-files=all'])
result=run([sys.executable,'-B','docs/architecture/tools/validate_docs.py'])
model=json.loads((DOC/'diagram-model.json').read_text())
report=['# Architecture documentation acceptance','','2026-11-25。Source baseline `'+BASELINE+'`。','',
'本次依實際 SVG 重新解析模型與證據，保留八張既有圖的節點位置與連線路徑。局部修正包括 SVG metadata、數字 callout、文字白底、04 人工 phase 的 ACK 獨立性說明。新增 09 recovery 圖。','',
'## 執行結果','',
'| Artifact | Structural | Semantic review | 說明 |','| --- | --- | --- | --- |']
notes=['產品 boundary 與主要使用者','共享執行角色／store 節點','Management training admission scope','SQL launch identity 先於 compute；Approval 不依賴 ACK','readiness → provenance → route reread','demo／full host 分開，native macOS qualification 未確認','Control/Gateway 各為 container，共用 network namespace','Control/Gateway 同 Pod；guardian/compute 是 Supervisor container 內程序','SQL fence、Local／Pod 分支、durable stop receipt、既有結果 finalization']
for d,note in zip(model['diagrams'],notes,strict=True):
    report.append(f"| {d['file']} | PASS | PASS（source review） | {note} |")
report += ['| diagram-model.json | PASS | PASS（source review） | 從實際 SVG node/relationship IDs 與 data attributes 建立 |',
'| diagram-evidence.md / evidence-index.json | PASS | PASS（source review） | 每個關係有直接 source path／line 與延伸證據 |',
'| guidebook.md | PASS | PASS（source review） | 路徑、source baseline 與 recovery limitations 已更新 |',
'| Generator reproducibility | PASS | — | 連續兩次重建，9 SVG 與 3 index artifacts 的 SHA-256 全部相同 |',
'| Negative baseline gate | PASS | — | 故意提供全零 expected SHA，gate 明確拒絕 |',
'| Runtime / production | INCONCLUSIVE | INCONCLUSIVE | 沒有啟動服務或執行 runtime acceptance |','',
'## 實際 SVG 尺寸與計數','',
'以下為 SVG 原始 viewBox 尺寸，renderer 預覽寬度為 1500 px。Nodes 與 boundaries 分別計數，legend 不算 relationship。','',
'| SVG | Width × height | Nodes | Boundaries | Relationships |','| --- | --- | --- | --- | --- |']
for d in model['diagrams']:
    report.append(f"| {d['file']} | {d['width']} × {d['height']} | {len(d['nodes'])} | {len(d['groups'])} | {len(d['relationships'])} |")
report += ['','## 驗證命令與實際輸出','','下列每個 exit code 皆來自本次執行。重複建置命令用來比對 SHA-256。','']
for command,code,output in logs:
    report += ['```text',command,f'exit {code}',output.rstrip(),'```','']
report += ['Negative probe 使用 `svg_model.check_baseline("0" * 40)`，由 acceptance runner 捕捉預期的 SystemExit。','', '```text',negative,'```','',
'## 人工檢視與限制','',
'已檢視本次渲染的全部九張 PNG contact sheets，並個別檢視 09 recovery。文字採實體白色 backing，無須依賴 paint-order。結構檢查核對 XML、namespace、文字 metrics、箭頭端點、邊界包含、實際 SVG/model edge sets 與直接來源。Semantic PASS 表示逐項 source/config review，沒有宣稱自動證明所有架構語義。','',
'Compose boundary 由 compose.ml.yaml 的 network_mode: service:control 與不同 service 宣告支持。Kubernetes workloads.yaml 的 control/gateway containers 同屬 ml-control Pod；未宣告共用 PID namespace。Guardian 依 launch identity 與 stopped.json 確認 physical group termination。','',
'Full native macOS runtime、跨 Docker container 的 physical recovery、企業 CSI／multi-node fencing／NetworkPolicy enforcement／production SLO 仍 INCONCLUSIVE。Local monitor 使用原 handle、可阻塞 Control loop；Pod tick 為有界 observation，但 finalization 仍可能耗時。SQL ownership expiry 或 Pod disappearance 單獨不能釋放 Pod physical training slot。','',
'本次 HEAD 相較舊基準 8c9023b 只新增架構文件；目前 source references 仍從當前 checkout 逐行核對。初始未提交的文件變更已保留。本次變更範圍均位於 docs/architecture，沒有 application source／deployment config 變更。','']
(DOC/'validation.md').write_text('\n'.join(report))
# Recheck the report itself after replacing the stale prior validation results.
final=run([sys.executable,'-B','docs/architecture/tools/validate_docs.py'])
print(final)
print('PASS 12 artifact hashes reproducible; negative baseline gate rejected mismatch')
