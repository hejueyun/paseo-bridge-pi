#!/usr/bin/env bash
# Runs the bridge against the installed pi and Paseo, in Paseo and pi folders of its own and with a fake model:
# no GPU, nothing of the real ~/.paseo or ~/.pi is changed. Run it after an update of either.
#   tests/run.sh                 with only the plugins the bridge deals with
#   tests/run.sh --mine          with every plugin of ~/.pi/agent as well
#   tests/run.sh [--mine] 断线   one group
# KEEP=1 leaves the folders with the logs.
set -u
REPO=$(cd "$(dirname "$0")/.." && pwd)
GROUPS_=(终端开始 手机开始 断线 补上 接入 消息 回退 审查 连不上)
MINE=; [ "${1:-}" = --mine ] && { MINE=--mine; shift; }
if [ $# = 0 ]; then
  OUT=$(mktemp -d); trap 'rm -rf "$OUT"' EXIT
  # Three at a time: each has a daemon and several pi.
  printf '%s\n' "${GROUPS_[@]}" | xargs -P 3 -I{} bash -c '"$1" $2 "$3" > "$4/$3" 2>&1 || touch "$4/bad"; cat "$4/$3"' _ "$0" "$MINE" {} "$OUT"
  [ ! -e "$OUT/bad" ] && echo "全部通过" || { echo "有没过的。用 KEEP=1 单独跑那一组，会留下日志"; exit 1; }
  exit
fi

# --- a Paseo, a pi and a model of its own ----------------------------------------------------------------
W=$(mktemp -d)
read -r P L < <(python3 -c 'import socket; s=[socket.create_server(("127.0.0.1", 0)) for _ in "ab"]; print(*[x.getsockname()[1] for x in s])')
export PASEO_HOME=$W/paseo PI_CODING_AGENT_DIR=$W/agent PI_PASEO_BRIDGE_DIR=$W/bridge PI_PASEO_BRIDGE_DEBUG=1 PI_OFFLINE=1 LOG=$W/llm.log LLM_PORT=$L W
export PI_REAL_BIN=$W/real-pi   # what the shim starts when no terminal has the session
unset PASEO_AGENT_ID PASEO_WORKSPACE_ID PASEO_HOST PASEO_LISTEN PASEO_PASSWORD
mkdir -p "$W"/{agent/prompts,paseo,a,b,c,d,broken,slow}; touch "$W/real.log" "$LOG"
printf '#!/bin/sh\necho "$@" >> "%s/real.log"\nexec pi "$@"\n' "$W" > "$W/real-pi"
printf '#!/bin/sh\nsleep 3\necho broken\nexit 1\n' > "$W/broken/paseo"
printf '#!/bin/sh\nsleep 2\necho "Warning: 有点慢" >&2\nexec %s "$@"\n' "$(command -v paseo)" > "$W/slow/paseo"
chmod +x "$W/real-pi" "$W/broken/paseo" "$W/slow/paseo"
tm() { tmux -L "pbt$$" "$@"; }
trap 'tm kill-server 2>/dev/null; paseo daemon stop --home "$W/paseo" >/dev/null 2>&1; kill $LLM 2>/dev/null; [ -n "${KEEP:-}" ] && echo "$W" || rm -rf "$W"' EXIT
node "$REPO/tests/llm.mjs" & LLM=$!
echo "{\"providers\":{\"fake\":{\"baseUrl\":\"http://127.0.0.1:$L/v1\",\"api\":\"openai-completions\",\"apiKey\":\"none\",\"models\":[{\"id\":\"fake\",\"reasoning\":true,\"input\":[\"text\",\"image\"],\"contextWindow\":100000,\"maxTokens\":4000}]}}}" > "$W/agent/models.json"
echo "{\"version\":1,\"daemon\":{\"listen\":\"127.0.0.1:$P\",\"relay\":{\"enabled\":false}},\"agents\":{\"providers\":{\"pi\":{\"command\":[\"/usr/bin/env\",\"node\",\"$REPO/shim/pi-paseo-shim.js\"]}}}}" > "$W/paseo/config.json"
[ "$1" = 终端开始 ] && echo "{\"version\":1,\"daemon\":{\"listen\":\"127.0.0.1:$P\",\"relay\":{\"enabled\":false}}}" > "$W/paseo/config.json"
echo 'TEMPLATE $1' > "$W/agent/prompts/tpl.md"
cat > "$W/slow.ts" <<'TS'
// A plugin that loads slowly (SLOW_LOAD, ms), swallows SWALLOW and thinks for 0.4 s about everything else.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export default async (pi) => {
  await sleep(Number(process.env.SLOW_LOAD ?? 0));
  pi.on("input", async (event) => (event.text === "SWALLOW" ? { action: "handled" } : void (await sleep(400))));
};
TS
python3 - "$REPO" "$W" "$MINE" <<'PY'
import json, os, sys
repo, w, mine = sys.argv[1:]; agent = w + "/agent"; home = os.path.expanduser("~/.pi/agent")
packages = [repo, home + "/npm/node_modules/@juicesharp/rpiv-ask-user-question"]
review = home + "/git/github.com/earendil-works/pi-review"
if os.path.isdir(review): packages.append(review)
if mine == "--mine":
    for source in json.load(open(home + "/settings.json"))["packages"]:
        source = source if isinstance(source, str) else source["source"]
        kind, _, name = source.partition(":")
        path = {"npm": home + "/npm/node_modules/" + name, "git": home + "/git/" + name}.get(kind, os.path.normpath(os.path.join(home, source)))
        if path not in packages and os.path.basename(path) != "paseo-bridge-pi": packages.append(path)   # the one under test is there already
    os.symlink(home + "/extensions", agent + "/extensions")
json.dump({"defaultProvider": "fake", "defaultModel": "fake", "defaultThinkingLevel": "high", "lastChangelogVersion": "999.0.0", "compaction": {"keepRecentTokens": 5}, "retry": {"baseDelayMs": 1000},
           "packages": packages, "extensions": [w + "/slow.ts"]}, open(agent + "/settings.json", "w"))
PY
stopped() { paseo daemon stop --home "$W/paseo" >/dev/null; }
daemon() { paseo start --home "$W/paseo" --timeout 60 >/dev/null; }
daemon || { echo "测试用的 Paseo 没起来"; exit 1; }

BAD=0
ok() { if eval "$2"; then echo "  通过  $1"; else echo "  没过  $1"; BAD=1; fi; }
until_() { for _ in $(seq "${2:-60}"); do eval "$1" && return 0; sleep .25; done; return 1; }
term() { tm new-session -d -s "$1" -x 130 -y 45 -c "$W/${3:-$1}" "bash -c '${4:-}pi $2; exec bash --norc'"; until_ "scr $1 | grep -q 'fake'" 80; sleep 1; }
type_() { tm send-keys -t "=$1:" -l "$2"; sleep .4; tm send-keys -t "=$1:" Enter; }
scr() { tm capture-pane -p -t "=$1:"; }
agent() { paseo ls --json | python3 -c 'import json,sys; print(next((a["id"] for a in json.load(sys.stdin) if a["cwd"]==sys.argv[1]), ""))' "$W/$1"; }
state() { paseo ls --json | python3 -c 'import json,sys; print(next(a["status"] for a in json.load(sys.stdin) if a["id"]==sys.argv[1]))' "$1"; }
session() { python3 -c 'import json,glob,sys; [print(d["persistence"]["nativeHandle"]) for d in map(lambda f: json.load(open(f)), glob.glob(sys.argv[1]+"/agents/*/*.json")) if d["id"]==sys.argv[2]]' "$PASEO_HOME" "$1"; }
forks() { python3 -c 'import json,sys; p=[e["parentId"] for e in map(json.loads, open(sys.argv[1])) if e.get("parentId")]; print(len(p)-len(set(p)))' "$(session "$1")"; }
phone() { timeout 30 paseo send "$@" >/dev/null 2>&1; }
asked() { until_ "[ \"\$(paseo permit ls -q | wc -l)\" = 1 ]"; }
heard() { until_ "grep -q '$1' $LOG" "${2:-60}"; }
shows() { until_ "paseo logs $1 2>/dev/null | grep -q '$2'" "${3:-60}"; }
words() { paseo logs "$1" | grep -o '\bw[0-9]\+\b' | tr '\n' ' '; }   # of the SLOW answers, in the order the phone has them
upto() { seq -f 'w%g' 0 "$1" | tr '\n' ' '; }
real() { wc -l < "$W/real.log"; }   # how often a pi without a terminal was started
anew() { local now; now=$(agent a); [ -n "$now" ] && [ "$now" != "$1" ]; }   # synced: Paseo has the session of terminal a under a new id
times() { paseo logs "$1" 2>/dev/null | grep -o "$2" | wc -l; }
alarms() { grep -c '"reason":"error"\|turn_failed' "$W/paseo/daemon.log"; }   # what the phone gets an error alert for
new() { term "$1" "" "$1" "${3:-}"; type_ "$1" "$2"; until_ "[ -n \"\$(agent $1)\" ]"; agent "$1"; }

终端开始() {
  term a ""; type_ a "/paseo-bridge"; until_ "scr a | grep -q 安装："; [ -n "${KEEP:-}" ] && scr a > "$W/menu1"; tm send-keys -t =a: Enter; ok "从选单装上，不用重启 Paseo" "until_ 'scr a | grep -q 装好了'"
  type_ a "from terminal"; until_ '[ -n "$(agent a)" ]'; A=$(agent a); ok "出现在 Paseo" '[ -n "$A" ]'; sleep 1
  phone "$A" "from phone"; ok "手机的消息进终端" "scr a | grep -q 'ECHO from phone'"
  type_ a "typed again"; ok "终端的消息到手机" "shows $A 'ECHO typed again'"
  phone "$A" "SLOW8 a" --no-wait; heard "SLOW8 a"; sleep 1; phone "$A" "cut in" --no-wait --behavior steer   # what the phone app does
  ok "模型忙时手机插话，不打断" "shows $A 'ECHO cut in' && until_ '[ \$(state $A) = idle ]' 20 && scr a | grep -q 'w7' && ! scr a | grep -q aborted"
  phone "$A" "SLOW a" --no-wait; heard "SLOW a"; sleep 1; paseo stop "$A" >/dev/null; ok "手机上能停" "until_ 'scr a | grep -q aborted' 20 && [ \$(state $A) = idle ]"
  paseo agent update "$A" --thinking low >/dev/null; ok "手机改思考强度" "until_ 'scr a | grep -qE \"low\"' 20"
  type_ a "ASK 1"; asked; paseo permit allow "$A" --input '{"answers":{"Colour":"Blue"}}' >/dev/null; ok "手机回答提问" "heard 'Which colour?..=..Blue'"; sleep 1
  type_ a "ASK2 2"; asked; paseo permit allow "$A" --input '{"answers":{"Colour":"Red","Size":"Small, Large"}}' >/dev/null; ok "多选" "heard 'Small, Large'"; sleep 1
  type_ a "ASK 3"; asked; tm send-keys -t =a: Enter; ok "终端先答，手机上的问题收起" "until_ '[ -z \"\$(paseo permit ls -q)\" ]'"; sleep 1
  type_ a "ASK 4"; asked; paseo stop "$A" >/dev/null; ok "提问时在手机停止" "until_ 'scr a | grep -q \"no answer\"' 20 && [ \$(state $A) = idle ]"
  tm kill-session -t =a; sleep 12; ok "终端关掉，没人说话就不另开 pi" "[ \$(real) = 0 ]"
  phone "$A" "terminal is gone"; ok "终端关掉，手机接着聊" "heard 'terminal is gone'"
  ok "思考强度不跳回去" "[ \$(grep -o '\"thinkingLevel\":\"[a-z]*\"' '$(session "$A")' | tail -1 | cut -d: -f2) = '\"low\"' ]"
  term a "-c"; type_ a "back again"; ok "终端再打开，接在后面" "shows $A 'ECHO back again'"
  ok "对话没有分叉" "[ \$(forks $A) = 0 ]"
  type_ a "/paseo-bridge"; ok "选单显示连接状态" "until_ 'scr a | grep -q 手机能看到'"; [ -n "${KEEP:-}" ] && scr a > "$W/menu2"; tm send-keys -t =a: Escape; sleep .5
  type_ a "/paseo-bridge uninstall"; ok "能还原设置" "until_ '! grep -q shim $W/paseo/config.json'"
}

手机开始() {
  paseo run --provider pi --cwd "$W/b" "born on phone" >/dev/null 2>&1; B=$(agent b); term b "--session $(session "$B")"; until_ "grep -q attached $W/bridge/debug.log"; sleep 2
  type_ b "terminal takes over"; ok "终端接手" "shows $B 'ECHO terminal takes over'"
  tm new-session -d -s b2 -x 130 -y 45 "pi --session $(session "$B")"; ok "第二个终端打开时提醒" "until_ 'scr b2 | grep -q 另一个终端'"
  ok "对话没有分叉" "[ \$(forks $B) = 0 ]"
  paseo run --provider pi --cwd "$W/c" "first" >/dev/null 2>&1; C=$(agent c); phone "$C" "SLOW c" --no-wait; heard "SLOW c"; term c "--session $(session "$C")"; ok "手机正在回复时打开，提醒" "until_ 'scr c | grep -q 还在回复' 20"
  type_ b "SLOW kill"; heard "SLOW kill"; sleep 1; pkill -9 -P "$(tm list-panes -t =b -F '#{pane_pid}')"; ok "终端被强行杀掉，手机不会一直转" "until_ '[ \$(state $B) != running ]' 20"
  phone "$B" "after the kill"; ok "还能接着聊" "heard 'after the kill'"
}

断线() {
  A=$(new a "one")
  pkill -f "^[^ ]*node $REPO/shim/pi-paseo-shim.js .*$(session "$A")"; sleep 1; type_ a "two"; ok "Paseo 断开连接，自己接回来" "shows $A 'ECHO two'"
  stopped; sleep 1; type_ a "three"; heard three; sleep 1; daemon; ok "Paseo 重启，这期间说的也补上" "shows $A 'ECHO three' 100"
  phone "$A" "from phone"; type_ a "four"; ok "之后两边照常" "shows $A 'ECHO from phone' && shows $A 'ECHO four'"
  type_ a "SLOW24 x"; heard "SLOW24 x"; sleep 2; stopped; daemon
  ok "答到一半 Paseo 重启，后半段不丢也不重复" "until_ '[ \"\$(words $A)\" = \"$(upto 23)\" ]' 80 || { words $A; false; }"
  paseo agent archive "$A" --force >/dev/null 2>&1; sleep 8; type_ a "five"; heard five; sleep 5; ok "手机上归档了，不会自己冒回来" "[ -z \"\$(agent a)\" ]"
  term d "" d "PATH=$W/broken:\$PATH "; type_ d "hi"; heard '"last":"[^"]*user: hi'; sleep 1; type_ d "/new"; sleep 5; type_ d "still here"; ok "连接失败时换对话，pi 不崩" "heard 'still here'"
  python3 - "$W/bridge" <<'PY'
import glob, socket, sys
for at in glob.glob(sys.argv[1] + "/*.sock"):
    s = socket.socket(socket.AF_UNIX); s.connect(at); s.sendall(b'{"type":"paseo_bridge","event":"hello"}\ngarbage\nnull\n5\n'); s.close()
PY
  sleep 1; type_ d "alive"; type_ a "alive too"; ok "收到坏数据，pi 不崩" "heard 'user: alive\"' && heard 'alive too'"
  A=$(new c "one"); type_ c "SLOW16 z"; heard "SLOW16 z"; sleep 1; python3 - "$W/bridge" > "$W/script" <<'PY'
import glob, socket, sys
for at in glob.glob(sys.argv[1] + "/*.sock"):
    s = socket.socket(socket.AF_UNIX); s.connect(at); s.settimeout(5); s.sendall(b'{"id":1,"type":"abort"}\n'); print(s.recv(999).decode())
PY
  ok "别的脚本连进来会被拒绝，手机上的内容不断" "until_ '[ \"\$(words $A)\" = \"$(upto 15)\" ]' && grep -q 'paseo send' $W/script && ! scr c | grep -q aborted"
  ok "对话没有分叉" "[ \$(forks $A) = 0 ]"
}

补上() {   # what is said while Paseo is away, when its own import of the file would not bring it
  # This terminal cannot call paseo, so only the phone opens the session again.
  term b "" b "PATH=$W/broken:\$PATH "; type_ b "one"; heard "user: one"; sleep 1; paseo import --provider pi "$(ls "$W"/agent/sessions/*/*.jsonl)" --cwd "$W/b" >/dev/null; B=$(agent b); sleep 2
  stopped; type_ b "gap 1"; heard "gap 1"; type_ b "SLOW8 b"; heard "SLOW8 b"; until_ "scr b | grep -q w7"; daemon; phone "$B" "quick"
  ok "Paseo 一启动手机就发消息，断线时说的不丢" "shows $B 'ECHO gap 1' && shows $B 'ECHO quick' && [ \"\$(words $B)\" = \"$(upto 7)\" ] && [ \$(times $B 'gap 1') = 2 ] && [ \$(times $B quick) = 2 ] && until_ '[ \$(state $B) = idle ]' 20"
  type_ b "later"; ok "之后照常" "shows $B 'ECHO later' && [ \$(forks $B) = 0 ] && [ \$(real) = 0 ]"
  A=$(new a "one"); sleep 1
  for n in 1 2 3; do stopped; type_ a "down $n"; heard "down $n"; daemon; sleep .$((n * 3)); phone "$A" "at once $n"; shows "$A" "ECHO at once $n"; done
  ok "三次重启后马上发消息，都不缺不重" "[ \$(times $A 'ECHO down') = 3 ] && [ \$(times $A 'User. at once') = 3 ] && [ \$(times $A 'ECHO at once') = 3 ] && [ \$(times $A '\(User. \|问的）\)down') = 3 ] || { paseo logs $A; false; }"
  type_ a "SLOW8 cut"; heard "SLOW8 cut"; sleep 1; stopped; until_ "scr a | grep -q w7"; type_ a "after the cut"; heard "after the cut"; sleep 1; daemon
  ok "答到一半断线，断线时又说了一轮" "shows $A 'ECHO after the cut' && [ \"\$(words $A)\" = \"$(upto 7)\" ] || { words $A; false; }"
  stopped; type_ a "ASK away"; until_ "scr a | grep -q 'Which colour'"; sleep .5; tm send-keys -t =a: Enter; sleep 1; type_ a "answered"; heard answered; daemon
  ok "断线时答过的提问，不再弹到手机上" "shows $A 'ECHO answered' && sleep 1 && [ -z \"\$(paseo permit ls -q)\" ]"
  type_ a "SLOW a"; heard "SLOW a"; sleep 1; tm send-keys -t =a: Escape; until_ "[ \$(state $A) = idle ]"; stopped; type_ a "SLOW b"; heard "SLOW b"; sleep 1; tm send-keys -t =a: Escape; sleep 1; type_ a "FAIL now"; heard "FAIL now"; sleep 1; daemon
  ok "终端里按停止、断线时的旧报错，都不推送到手机" "shows $A '出错：.*bad request' && [ \$(alarms) = 0 ] && until_ '[ \$(state $A) = idle ]' 20 && ! ls $W/bridge/*.history 2>/dev/null"
  type_ a "FAIL live"; ok "真的出错还是会提醒" "until_ '[ \$(alarms) -gt 0 ]' 40"
  tm kill-session -t =a; stopped; sleep 1; term a "-c"; type_ a "early"; heard "early"; sleep 1; daemon; ok "Paseo 没开时打开旧对话，说的话之后补上" "shows $A 'ECHO early' && sleep 1 && [ \$(times $A 'ECHO early') = 1 ]"
  tm kill-session -t =a; sleep 1; tm new-session -d -s a -x 130 -y 45 -c "$W/a" "pi -c 'WAIT x'"; ok "模型出字慢，不误报缺内容" "shows $A 'ECHO WAIT x' && ! scr a | grep -q 手机上缺了"
  ok "没有重复，没有分叉" "[ \$(times $A 'ECHO answered') = 1 ] && [ \$(times $A 'ECHO after the cut') = 1 ] && [ \$(forks $A) = 0 ] && [ \$(real) = 0 ]"
}

back_to() {   # /tree in terminal $1, two entries up; $2: summary
  type_ "$1" "/tree"; sleep 1; for key in Up Up Enter; do tm send-keys -t "=$1:" $key; sleep .4; done
  [ "${2:-}" = summary ] && { tm send-keys -t "=$1:" Down; sleep .3; }; tm send-keys -t "=$1:" Enter; sleep 1
}

回退() {
  A=$(new a "one"); type_ a "two"; shows "$A" "ECHO two"; back_to a; type_ a "branch"; ok "/tree 退回，手机跟着退，马上说的话也不丢" "shows $A 'ECHO branch' && [ \$(times $A two) = 0 ] && [ \$(times $A 'ECHO one') = 1 ] && [ \$(times $A 'ECHO branch') = 1 ]"
  phone "$A" "from phone"; back_to a; ok "手机发的话也能退掉" "until_ '[ \$(times $A \"from phone\") = 0 ]' 20 && [ \$(times $A 'ECHO branch') = 1 ] && ! scr a | grep -q 和这里不一样"; sleep 1
  type_ a "three"; shows "$A" "ECHO three"; phone "$A" "/paseo-bridge auto on"; back_to a; ok "手机发过插件命令，也能跟着退" "until_ '[ \$(times $A three) = 0 ]' 20 && [ \$(times $A 'ECHO branch') = 1 ] && ! scr a | grep -q 和这里不一样"
  type_ a "/paseo-bridge sync"; until_ "scr a | grep -q 同步好了"; A=$(agent a); ok "退回后直接 sync，退掉的不会回来" "shows $A 'ECHO branch' && [ \$(times $A three) = 0 ]"
  stopped; type_ a "gap 2"; heard "gap 2"; daemon; ok "退回过的对话，断线时说的也补上" "shows $A 'ECHO gap 2' && [ \$(times $A 'ECHO gap 2') = 1 ]"
  if [ -z "$MINE" ]; then
    back_to a summary; phone "$A" "in between"; ok "/tree 写总结时手机发的消息不丢" "heard 'in between' && until_ 'paseo logs \$(agent a) 2>/dev/null | grep -q \"ECHO in between\"' && sleep 6 && [ \$(times \$(agent a) 'ECHO in between') = 1 ] && until_ '[ \$(state \$(agent a)) = idle ]' 20 && ! scr a | grep -q '⚠'"
  fi
  A=$(agent a); type_ a "gone later"; shows "$A" "ECHO gone later"; stopped; back_to a; tm send-keys -t =a: C-u; daemon
  ok "Paseo 没开时退回，开了以后自己同步" "until_ 'anew $A' 60 && [ \$(times \$(agent a) 'gone later') = 0 ] && ! scr a | grep -q '⚠'"
  A=$(agent a); type_ a "gone too"; shows "$A" "ECHO gone too"; stopped; back_to a; tm send-keys -t =a: C-u
  type_ a "unseen"; heard "unseen"; sleep 1; tm kill-session -t =a; sleep 1; daemon; term a "-c"
  ok "补不上的时候自己同步，不提醒" "until_ 'anew $A' 60 && shows \$(agent a) 'ECHO unseen' && ! scr a | grep -q '⚠'"; A=$(agent a)
  paseo agent update "$A" --name "my title" >/dev/null; type_ a "/paseo-bridge sync"; until_ "anew $A"; sleep 1; B=$(agent a)
  ok "/paseo-bridge sync 一步补全，名字不变，提醒消失" "[ -n '$B' ] && [ '$B' != '$A' ] && shows $B 'ECHO unseen' && [ \$(times $B 'ECHO unseen') = 1 ] && paseo ls --json | grep -q 'my title' && ! scr a | grep -q 手机上缺了"
  type_ a "after sync"; phone "$B" "phone after sync"; ok "sync 以后两边照常" "shows $B 'ECHO after sync' && shows $B 'ECHO phone after sync' && [ \$(times $B 'ECHO after sync') = 1 ] && [ \$(real) = 0 ]"
  paseo agent archive "$B" --force >/dev/null 2>&1; sleep 5; type_ a "archived"; heard archived; sleep 1; type_ a "/paseo-bridge sync"; ok "归档了的，sync 也能放回手机" "until_ '[ -n \"\$(agent a)\" ]' && shows \$(agent a) 'ECHO archived'"
  term b "" b "PATH=$W/slow:\$PATH "; type_ b "one"; heard "user: one"; until_ '[ -n "$(agent b)" ]'; sleep 3; type_ b "two"; B=$(agent b); shows "$B" "ECHO two"; back_to b; type_ b "typed at once"
  ok "paseo 又慢又有警告时，也跟着退，不丢话" "shows $B 'ECHO typed at once' && [ \$(times $B 'ECHO two') = 0 ]"
  F=$(session "$B"); type_ b "/paseo-bridge sync"; sleep 1; type_ b "/new"; ok "sync 时换了对话，原来那个还会回到手机上" "sleep 9; grep -lq '$F' $W/paseo/agents/*/*.json"
  paseo run --provider pi --cwd "$W/d" "only phone" >/dev/null 2>&1; D=$(agent d); phone "$D" "two"; F=$(session "$D"); term d "--session $F"; until_ "scr d | grep -q 'ECHO two'"; sleep 3; back_to d; until_ "[ \$(times $D two) = 0 ]"; tm kill-session -t =d; sleep 1; phone "$D" "goes on"
  ok "退回后关掉终端，手机接着的是退回后的对话" "grep -q '\"said\":\"only phone > goes on\"' $LOG && shows $D 'ECHO goes on'"
  N=$(ls "$W"/bridge/*.sock | wc -l); phone "$D" "/paseo-bridge sync"; sleep 5; ok "没开终端时从手机 sync，不占住对话" "[ \$(ls $W/bridge/*.sock | wc -l) = $N ] && [ \$(agent d) = $D ]"
  type_ a "SLOW16 busy"; heard "SLOW16 busy"; C=$(agent a); type_ a "/paseo-bridge sync"; ok "模型在回答时 sync 不打断" "until_ 'scr a | grep -q 模型还在忙' && shows $C w15 && [ \"\$(agent a)\" = $C ]"
}

review() {   # /review in terminal $1, in a branch of its own
  type_ "$1" "/review folder src"; until_ "scr $1 | grep -q 'Empty branch'"; tm send-keys -t "=$1:" Home; choose "$1" "Empty branch"
}
choose() {   # moves to the line $2 of the menu in terminal $1
  for _ in 1 2 3 4; do scr "$1" | grep -qE "(→|❯|>) *$2" && break; tm send-keys -t "=$1:" Down; sleep .3; done; tm send-keys -t "=$1:" Enter; sleep 1
}
连不上() {   # pi tries again three times, after 1, 2 and 4 s
  A=$(new a "one"); sleep 1
  type_ a "DOWN2 x"; ok "重试后连上了，手机不报错" "shows $A 'ECHO DOWN2 x' 80 && until_ '[ \$(state $A) = idle ]' 20 && [ \$(alarms) = 0 ]"
  type_ a "DOWN stop"; until_ "[ \$(grep -c '\"last\":.*user: DOWN stop' $LOG) = 3 ]"; sleep 1; tm send-keys -t =a: Escape
  ok "重试时在终端按停止，手机不报错" "until_ '[ \$(state $A) = idle ]' 20 && sleep 2 && [ \$(alarms) = 0 ]"
  phone "$A" "DOWN phone" --no-wait; until_ "[ \$(grep -c '\"last\":.*user: DOWN phone' $LOG) = 3 ]"; sleep 1; paseo stop "$A" >/dev/null
  ok "重试时在手机停止，手机不报错" "until_ '[ \$(state $A) = idle ]' 20 && sleep 2 && [ \$(alarms) = 0 ]"
  N=$(alarms); type_ a "FAIL once"; until_ '[ $(alarms) -gt $N ]' 40; sleep 2; ONE=$(($(alarms) - N)); N=$(alarms)   # what one alert leaves in the log
  type_ a "DOWN y"; until_ "[ \$(grep -c '\"last\":.*user: DOWN y' $LOG) = 4 ]" 80; sleep 3
  ok "一直连不上，手机只报一次" "[ \$(alarms) = $((N + ONE)) ] || { echo \"$N + $ONE -> \$(alarms)\"; false; }"
  type_ a "after"; ok "之后照常" "shows $A 'ECHO after' && [ \$(forks $A) = 0 ]"
}

审查() {   # pi-review goes to a branch of its own and comes back
  [ -d ~/.pi/agent/git/github.com/earendil-works/pi-review ] || { echo "  跳过  没装 pi-review"; return; }
  git -C "$W/a" init -q; mkdir -p "$W/a/src"; echo x > "$W/a/src/x"
  A=$(new a "one"); type_ a "two"; shows "$A" "ECHO two"; review a
  ok "/review 时原来的对话还在手机上" "shows $A 'ECHO # Review' && [ \$(times $A 'ECHO one') = 1 ] && [ \$(times $A 'ECHO two') = 1 ]"
  type_ a "RXIN"; shows "$A" "ECHO RXIN"; type_ a "/end-review"; until_ "scr a | grep -q 'Return only'"; choose a "Return only"
  ok "/end-review 回来，手机上只去掉审查" "until_ '[ \$(times $A RXIN) = 0 ]' 20 && [ \$(times $A 'ECHO # Review') = 0 ] && [ \$(times $A 'ECHO one') = 1 ] && [ \$(times $A 'ECHO two') = 1 ]"
  type_ a "after"; ok "接着聊，没有提醒" "shows $A 'ECHO after' && [ \$(times $A 'ECHO after') = 1 ] && ! scr a | grep -q '⚠'"
  review a; shows "$A" "ECHO # Review"; tm kill-session -t =a; sleep 1; term a "-c"; until_ "[ \$(state $A) = idle ]"; sleep 3; type_ a "reopened"; shows "$A" "ECHO reopened"
  type_ a "/end-review"; until_ "scr a | grep -q 'Return only'"; choose a "Return and summarize"
  ok "审查中途重开过终端，带总结回来也一样" "until_ '[ \$(times $A reopened) = 0 ]' 40 && [ \$(times $A 'ECHO # Review') = 0 ] && [ \$(times $A 'ECHO after') = 1 ] && ! scr a | grep -q '⚠'"
  tm send-keys -t =a: C-u; back_to a; ok "之后 /tree 退回照常" "until_ '[ \$(times $A \"ECHO after\") = 0 ]' 20 && [ \$(times $A 'ECHO two') = 1 ] && ! scr a | grep -q '⚠'"
  tm send-keys -t =a: C-u; review a; shows "$A" "ECHO # Review"; type_ a "/end-review"; until_ "scr a | grep -q 'Return only'"; choose a "Return and fix"
  ok "回来接着修，手机上只去掉审查" "shows $A 'ECHO Use the latest' && [ \$(times $A 'ECHO # Review') = 0 ] && [ \$(times $A 'ECHO two') = 1 ] && ! scr a | grep -q '⚠'"
  type_ a "left over"; shows "$A" "ECHO left over"; stopped; sleep 1; back_to a; tm send-keys -t =a: C-u; daemon   # the phone keeps what the terminal went back from
  until_ "[ -n \"\$(agent a)\" ]"; review a; until_ "scr a | grep -q 'ECHO # Review'"; sleep 1; type_ a "/end-review"; until_ "scr a | grep -q 'Return only'"; choose a "Return only"
  ok "手机上留着旧内容，自己重新同步" "until_ 'paseo logs \$(agent a) | grep -q \"ECHO two\" && ! paseo logs \$(agent a) | grep -qE \"left over|# Review\"' 80; sleep 5; ! scr a | grep -q '⚠' && [ \$(grep -c 'paseo delete' $W/bridge/debug.log) = 1 ]"
  A=$(agent a); type_ a "at the end"; ok "同步以后照常" "shows $A 'User. at the end' && [ \$(times $A 'at the end') -le 2 ] && [ \$(real) = 0 ]"
  [ -n "${KEEP:-}" ] && { scr a; paseo logs "$A"; }; ok "没有另开 pi" "[ \$(real) = 0 ]"
}

接入() {
  A=$(new a "TOOL 1"); ok "第一轮就接入，内容完整" "until_ '[ \"\$(words $A)\" = \"$(upto 7)\" ]' 80 || { words $A; false; }"
  ok "工具只出现一次，没有被当成中断" "[ \$(paseo logs $A | grep -c 'sleep 3') = 1 ] && ! paseo logs $A | grep -qi interrupted"
  C=$(new c "ASK 1"); asked; ok "第一轮的提问到手机" "[ \"\$(paseo permit ls -q | wc -l)\" = 1 ]"
  tm send-keys -t =c: Enter; ok "终端先答，手机上的问题收起" "until_ '[ -z \"\$(paseo permit ls -q)\" ]'"
  term b ""; type_ b "/paseo-bridge auto off"; sleep 1; type_ b "quiet"; heard quiet; sleep 5; ok "auto off：不自动出现" "[ -z \"\$(agent b)\" ]"
  type_ b "SLOW16 y"; heard "SLOW16 y"; sleep 2; paseo import --provider pi "$(grep -l quiet "$W"/agent/sessions/*/*.jsonl)" --cwd "$W/b" >/dev/null; B=$(agent b)
  ok "答到一半从手机导入，内容完整" "until_ '[ \"\$(words $B)\" = \"$(upto 15)\" ]' 80 || { words $B; false; }"
  phone "$B" "phone too"; type_ b "terminal too"; ok "auto off：两边都用也不分叉" "shows $B 'ECHO terminal too' && [ \$(forks $B) = 0 ] && [ \$(real) = 0 ]"
}

消息() {
  A=$(new a "one" "SLOW_LOAD=1500 "); sleep 1
  type_ a "/reload"; sleep .5; phone "$A" "during reload"; ok "/reload 时手机发消息" "heard 'during reload' && [ \$(real) = 0 ] && [ \$(forks $A) = 0 ]"
  sleep 5; paseo agent update "$A" --thinking low >/dev/null; type_ a "after reload"; ok "/reload 以后照常" "shows $A 'ECHO after reload' && scr a | grep -q low"
  if [ -z "$MINE" ]; then   # pi-vcc compacts without the model
    type_ a "/compact"; heard 'ummar' ; sleep 1; phone "$A" "while compacting"; ok "压缩时手机发的消息不丢" "heard 'while compacting' && shows $A 'ECHO while compacting' && [ \$(grep -c 'user: while compacting\"' $LOG) = 1 ]"
  fi
  phone "$A" "/tpl x"; ok "手机上用模板，只出现一次" "shows $A 'ECHO TEMPLATE x' && [ \$(paseo logs $A | grep -c '^.User.*\(tpl\|TEMPLATE\)') = 1 ]"
  C=$(new c "one" "PI_PASEO_BRIDGE_START_MS=3000 "); phone "$C" "SWALLOW"; ok "插件吃掉的消息，手机不会一直转" "until_ '[ \$(state $C) = idle ]' 40 && until_ 'cat $W/paseo/paseo.db* | grep -aq 没有开始回答'"
  python3 - "$W/bridge" <<'PY' &
# In Paseo's place: how much the terminal sends for a 17 KB answer.
import glob, json, os, socket, sys
s = socket.socket(socket.AF_UNIX); s.connect(sorted(glob.glob(sys.argv[1] + "/*.sock"))[0]); s.sendall(b'{"type":"paseo_bridge","event":"hello"}\n{"id":1,"type":"prompt","message":"LONG"}\n'); s.settimeout(30)
size = 0; tail = b""
while b'"type":"agent_end"' not in tail:
    data = s.recv(1 << 16)
    if not data: break
    size += len(data); tail = tail[-100:] + data
print(size, file=open(sys.argv[1] + "/size", "w"))
PY
  ok "长回答不重复传整段" "until_ '[ -s $W/bridge/size ]' 80 && [ \$(cat $W/bridge/size) -lt 1000000 ]"
}

echo "$1"; "$1"
[ $BAD = 0 ]
