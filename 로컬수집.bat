@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem GitHub Actions 대신 이 PC에서 수집 후 업로드 (Actions가 네이버에 막힐 때 사용)
node scripts\collect.mjs || goto :end
git add data/activity.json
git diff --cached --quiet && echo 변경 없음 && goto :end
git commit -m "data: 로컬 수집 갱신"
git push
:end
pause
