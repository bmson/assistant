#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEST_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/assistant-staged-release.XXXXXX")"
trap 'rm -rf "$TEST_ROOT"' EXIT
mkdir -p "$TEST_ROOT/bin"
export STUB_ROOT="$TEST_ROOT" STUB_CURL_CALLS="$TEST_ROOT/curl-calls" STUB_RELEASE_CALLS="$TEST_ROOT/release-calls" STUB_SERVICE_UPDATE_CALLS="$TEST_ROOT/service-update-calls" STUB_DRAIN_CALLS="$TEST_ROOT/drain-calls" PROJECT=test-project REGION=us-west1 TAG=abc123
export IMAGE_ROOT=us-west1-docker.pkg.dev/test-project/assistant RELEASE_HEALTH_ATTEMPTS=1 RELEASE_HEALTH_INTERVAL_SECONDS=0 RELEASE_MANIFEST_PATH="$TEST_ROOT/manifest.json"
POSTGRES_SCHEMA_VERSION="$(node "$ROOT/release-schema-version.mjs" postgres)"
POSTGRES_PREVIOUS_SCHEMA_VERSION=$((POSTGRES_SCHEMA_VERSION - 1))
export POSTGRES_SCHEMA_VERSION POSTGRES_PREVIOUS_SCHEMA_VERSION

cat >"$TEST_ROOT/bin/gcloud" <<'PY'
#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
p=Path(os.environ['STUB_ROOT'])/'state.json'; s=json.loads(p.read_text()); a=sys.argv[1:]
if a[:4]==['run','services','update-traffic','assistant-agent'] or a[:4]==['run','services','update-traffic','assistant-web']:
 with open(os.environ['STUB_RELEASE_CALLS'],'a') as f: f.write('gcloud '+' '.join(a)+'\n')
def val(k):
 for i,x in enumerate(a):
  if x==k and i+1<len(a): return a[i+1]
  if x.startswith(k+'='): return x.split('=',1)[1]
 return ''
def save(): p.write_text(json.dumps(s))
if a[:3]==['artifacts','docker','images']:
 image=a[4] if len(a)>4 else ''
 if os.getenv('FAIL_AGENT_BUILD')=='1' and '/agent:' in image: sys.exit(1)
 print('sha256:'+('a' if '/agent:' in image else 'b')*64); sys.exit(0)
if a[:3]==['run','jobs','describe']:
 name=a[3]; containers=[{'image':s[name]['image']}]
 shape=os.getenv('STUB_JOB_SHAPE','v1')
 job={'template':{'template':{'containers':containers}}} if shape=='v2' else {'spec':{'template':{'spec':{'template':{'spec':{'containers':containers}}}}}}
 print(json.dumps(job)); sys.exit(0)
if a[:3]==['run','jobs','update']:
 name=a[3]; s[name]['next']+=1
 image=val('--image')
 if os.getenv('FAIL_WORKER_UPDATE')=='1': sys.exit(1)
 s[name]['image']=('registry/stale' if os.getenv('STALE_WORKER_IMAGE')=='1' and 'sha256:' in image else image)
 save(); sys.exit(0)
if a[:3]==['run','services','describe']:
 name=a[3]; svc=s[name]
 if '--format=json' in a:
  traffic=[]
  for revision,pct in svc['traffic'].items():
   tags=[x for x in svc.get('tags',[]) if x['revision']==revision]
   if tags:
    traffic += [{'revisionName':revision,'tag':x['tag'],'percent':pct if index==0 else 0,'url':f"https://{x['tag']}-{name}.example"} for index,x in enumerate(tags)]
   else:
    traffic.append({'revisionName':revision,'percent':pct})
  active_revisions=set(svc['traffic'])
  traffic += [{'revisionName':x['revision'],'tag':x['tag'],'percent':0,'url':f"https://{x['tag']}-{name}.example"} for x in svc.get('tags',[]) if x['revision'] not in active_revisions]
  traffic += [{'revisionName':x['revision'],'tag':x['tag'],'percent':0,'url':f"https://{x['tag']}-{name}.example"} for x in svc.get('staged',[]) if x['tag']]
  latest=svc.get('staged',[])[-1] if svc.get('staged') else {'revision':svc['revision'],'image':'legacy-image'}
  print(json.dumps({'spec':{'template':{'spec':{'containers':[{'image':latest['image'],'env':[{'name':k,'value':v} for k,v in svc['env'].items()]}] }}},'status':{'latestCreatedRevisionName':latest['revision'],'url':f'https://{name}.example','traffic':traffic}})); sys.exit(0)
 if 'env[].name' in ' '.join(a): print(';'.join(svc['env'])); sys.exit(0)
 if 'value(status.url)' in ' '.join(a): print(f'https://{name}.example'); sys.exit(0)
if a[:3]==['run','revisions','describe']:
 revision=a[3]
 if os.getenv('FAIL_RESUME_DRAIN')=='1' and revision=='assistant-web-new2': sys.exit(1)
 for name,svc in s.items():
  if not isinstance(svc,dict): continue
  if svc.setdefault('revision',None) and svc.get('revision') not in svc.setdefault('revisions',{}):
   svc['revisions'][svc['revision']]={'env':dict(svc.get('env',{}))}; save()
  if revision in svc['revisions']:
   env=svc['revisions'][revision].get('env',{})
   image=svc['revisions'][revision].get('image','legacy-image')
   spec={'containers':[{'image':image,'env':[{'name':k,'value':v} for k,v in env.items()]}]}
   if os.getenv('STUB_WEB_TIMEOUT_MISSING')!='1': spec['timeoutSeconds']=int(os.getenv('STUB_WEB_TIMEOUT_SECONDS','300'))
   print(json.dumps({'metadata':{'name':revision},'spec':spec,'status':{'imageDigest':image}})); sys.exit(0)
  for stage in svc.get('staged',[]):
   if revision==stage['revision']:
    env=stage.get('env',{})
    spec={'containers':[{'image':stage.get('image',''),'env':[{'name':k,'value':v} for k,v in env.items()]}]}
    if os.getenv('STUB_WEB_TIMEOUT_MISSING')!='1': spec['timeoutSeconds']=int(os.getenv('STUB_WEB_TIMEOUT_SECONDS','300'))
    print(json.dumps({'metadata':{'name':revision},'spec':spec})); sys.exit(0)
 print('{}'); sys.exit(1)
if a[:3]==['run','services','update']:
 with open(os.environ['STUB_SERVICE_UPDATE_CALLS'],'a') as f: f.write(json.dumps(a)+'\n')
 name=a[3]
 if len(name)+len(val('--tag'))>46:
  print('traffic tag and service exceed Cloud Run limit', file=sys.stderr); sys.exit(2)
 if name=='assistant-agent' and os.getenv('FAIL_AGENT_STAGE')=='1': sys.exit(1)
 svc=s[name]; svc['next']+=1; suffix=val('--revision-suffix')
 rev=f"{name}-{suffix}" if suffix else f"{name}-new{svc['next']}"
 for item in val('--update-env-vars').split(','):
  if '=' in item:
   k,v=item.split('=',1); svc['env'][k]=v
 svc.setdefault('staged',[]).append({'revision':rev,'tag':val('--tag'),'image':val('--image'),'env':dict(svc['env'])}); svc.setdefault('revisions',{})[rev]={'env':dict(svc['env']),'image':val('--image')}; save()
 sys.exit(0)
if a[:3]==['run','services','update-traffic']:
 name=a[3]; mapping=val('--to-revisions'); svc=s[name]
 if '--remove-tags' in a:
  if os.getenv('FAIL_TAG_REMOVAL')=='1': sys.exit(1)
  tags=set(val('--remove-tags').split(','))
  svc['staged']=[stage for stage in svc.get('staged',[]) if stage.get('tag') not in tags]
  svc['tags']=[tag for tag in svc.get('tags',[]) if tag.get('tag') not in tags]
  if os.getenv('MUTATE_TRAFFIC_AFTER_TAG_REMOVAL')=='1': svc['traffic']={'web-raced':100}
  save(); sys.exit(0)
 if name=='assistant-agent' and os.getenv('FAIL_AGENT_PROMOTE')=='1' and 'agent-new' in mapping: sys.exit(1)
 if name=='assistant-web' and os.getenv('FAIL_WEB_PROMOTE')=='1' and 'web-new' in mapping: sys.exit(1)
 if name=='assistant-web' and os.getenv('FAIL_REPAUSE')=='1' and 'assistant-web-new1=100' in mapping and 'assistant-web-new2' in svc.get('traffic',{}): sys.exit(1)
 svc['traffic']={}
 for item in mapping.split(','):
  r,pct=item.split('=',1); svc['traffic'][r]=int(pct)
 if os.getenv('ADD_FOREIGN_TAG_TO_PROMOTED_REVISION')=='1' and name=='assistant-web':
  revision=next(iter(svc['traffic']))
  svc.setdefault('tags',[]).append({'revision':revision,'tag':'operator-canary'})
 save(); sys.exit(0)
print('unexpected gcloud: '+' '.join(a),file=sys.stderr); sys.exit(90)
PY

cat >"$TEST_ROOT/bin/curl" <<'PY'
#!/usr/bin/env python3
import json,os,sys
url=sys.argv[-1]; path=url.split('.example',1)[-1]
s=json.load(open(os.path.join(os.environ['STUB_ROOT'],'state.json')))
with open(os.environ['STUB_CURL_CALLS'],'a') as f: f.write(json.dumps({'url':url,'web':s['assistant-web']['traffic'],'agent':s['assistant-agent']['traffic']})+'\n')
agent_new=any('new' in r for r in s['assistant-agent']['traffic'])
web_new=any('new' in r for r in s['assistant-web']['traffic'])
legacy_live_web=url.startswith('https://assistant-web.example/') and not web_new
if path=='/ready': print('{"ready":false}' if os.getenv('UNHEALTHY_AGENT')=='1' else '{"ready":true}')
elif path=='/api/health':
 print(json.dumps({'ok':True,'service':'web','sha':'wrong' if os.getenv('UNHEALTHY_WEB')=='1' or (os.getenv('UNHEALTHY_LIVE_WEB')=='1' and 'assistant-web.example' in url) else os.environ['TAG']}))
elif path=='/api/ready':
 if legacy_live_web: sys.exit(22)
 print('{"ready":true}')
elif path=='/api/release-probe':
 if legacy_live_web: sys.exit(22)
 fail=(os.getenv('CANDIDATE_WEB_PROBE_FAIL')=='1' and 'candidate-' in url) or (os.getenv('FINAL_NEW_PAIR_PROBE_FAIL')=='1' and web_new and agent_new)
 fail=fail or (os.getenv('RESUME_WEB_PROBE_FAIL')=='1' and 'resume-' in url)
 if os.getenv('RESUME_LIVE_PROBE_FAIL')=='1' and url.startswith('https://assistant-web.example/'):
  if any('new' in rev for rev in s['assistant-web']['traffic']) and s['assistant-web']['env'].get('ASSISTANT_RELEASE_WRITES_PAUSED')=='false': fail=True
 if url.startswith('https://candidate-') or url.startswith('https://resume-'):
  tag=url.split('https://',1)[1].split('-assistant-web.example',1)[0]
  stage=next((x for x in s['assistant-web'].get('staged',[]) if x['tag']==tag),None)
  paused=(stage or {}).get('env',{}).get('ASSISTANT_RELEASE_WRITES_PAUSED','false')
 else:
  paused=s['assistant-web']['env'].get('ASSISTANT_RELEASE_WRITES_PAUSED','false')
 print(json.dumps({'ready':not fail,'writesPaused':paused=='true'}))
else: print('{}')
PY

cat >"$TEST_ROOT/bin/sleep" <<'PY'
#!/usr/bin/env python3
import os,sys
with open(os.environ['STUB_DRAIN_CALLS'],'a') as f: f.write(sys.argv[1]+'\n')
PY

chmod +x "$TEST_ROOT/bin/gcloud" "$TEST_ROOT/bin/curl" "$TEST_ROOT/bin/sleep"
export PATH="$TEST_ROOT/bin:$PATH"
# shellcheck source=infra/gcp/release-staged-services.sh
source "$ROOT/release-staged-services.sh"
fail() { echo "FAIL: $*" >&2; exit 1; }

v1_job='{"spec":{"template":{"spec":{"template":{"spec":{"containers":[{"image":"registry/v1-image"}]}}}}}}'
v2_job='{"template":{"template":{"containers":[{"image":"registry/v2-image"}]}}}'
[[ "$(release_job_image "$v1_job")" == registry/v1-image ]] || fail 'v1 job image path not parsed'
[[ "$(release_job_image "$v2_job")" == registry/v2-image ]] || fail 'v2 job image path not parsed'

reset_case() {
  cat >"$TEST_ROOT/state.json" <<JSON
{"assistant-agent":{"revision":"agent-old","traffic":{"agent-old":100},"env":{"QUEUE_DRIVER":"cloudtasks","ASSISTANT_RELEASE_API_CONTRACT":"3","ASSISTANT_RELEASE_SCHEMA_DRIVER":"postgres","ASSISTANT_RELEASE_SCHEMA_VERSION":"${POSTGRES_SCHEMA_VERSION}","ASSISTANT_RELEASE_WEB_API_MIN":"3","ASSISTANT_RELEASE_WEB_API_MAX":"3","ASSISTANT_RELEASE_SCHEMA_MIN":"${POSTGRES_SCHEMA_VERSION}","ASSISTANT_RELEASE_SCHEMA_MAX":"${POSTGRES_SCHEMA_VERSION}"},"next":0},"assistant-web":{"revision":"web-old","traffic":{"web-old":100},"env":{"ASSISTANT_RELEASE_API_CONTRACT":"3","ASSISTANT_RELEASE_AGENT_API_MIN":"3","ASSISTANT_RELEASE_AGENT_API_MAX":"3","ASSISTANT_RELEASE_SCHEMA_DRIVER":"postgres","ASSISTANT_RELEASE_SCHEMA_MIN":"${POSTGRES_SCHEMA_VERSION}","ASSISTANT_RELEASE_SCHEMA_MAX":"${POSTGRES_SCHEMA_VERSION}"},"next":0},"assistant-browser":{"image":"registry/old-browser","next":0},"assistant-processor":{"image":"registry/old-processor","next":0}}
JSON
  unset FAIL_AGENT_BUILD FAIL_AGENT_STAGE UNHEALTHY_AGENT UNHEALTHY_WEB UNHEALTHY_LIVE_WEB \
    CANDIDATE_WEB_PROBE_FAIL FINAL_NEW_PAIR_PROBE_FAIL RESUME_WEB_PROBE_FAIL RESUME_LIVE_PROBE_FAIL \
    FAIL_AGENT_PROMOTE FAIL_WEB_PROMOTE FAIL_REPAUSE FAIL_RESUME_DRAIN STUB_WEB_TIMEOUT_SECONDS STUB_WEB_TIMEOUT_MISSING \
    FAIL_WORKER_UPDATE STALE_WORKER_IMAGE FAIL_TAG_REMOVAL MUTATE_TRAFFIC_AFTER_TAG_REMOVAL \
    ADD_FOREIGN_TAG_TO_PROMOTED_REVISION AGENT_IMAGE_PUSH_DIGEST \
    GOOGLE_CALENDAR_OAUTH_CALLBACK_URL RELEASE_EMAIL_OBSERVER_WORKER_ENABLED
  : >"$STUB_CURL_CALLS"
  : >"$STUB_RELEASE_CALLS"
  : >"$STUB_SERVICE_UPDATE_CALLS"
  : >"$STUB_DRAIN_CALLS"
  export RELEASE_COMPONENTS=agent,web RELEASE_MODULES=none RELEASE_PERSISTENCE_DRIVER=postgres
  export PROJECT=test-project REGION=us-west1 REPO=assistant IMAGE_ROOT=us-west1-docker.pkg.dev/test-project/assistant
}

prepare_firestore_state() {
  export RELEASE_PERSISTENCE_DRIVER=firestore
  export PROJECT=bmson-assistant REGION=us-west1 REPO=assistant IMAGE_ROOT=us-west1-docker.pkg.dev/bmson-assistant/assistant
  export TAG=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa GITHUB_RUN_ID=12345 GITHUB_RUN_ATTEMPT=1
  python3 - "$TEST_ROOT/state.json" <<'PY'
import json,sys
p=sys.argv[1]; s=json.load(open(p))
for service in ('assistant-agent','assistant-web'):
    env=s[service]['env']; env['ASSISTANT_RELEASE_SCHEMA_DRIVER']='firestore'; env['ASSISTANT_RELEASE_SCHEMA_MIN']='1'; env['ASSISTANT_RELEASE_SCHEMA_MAX']='1'
open(p,'w').write(json.dumps(s))
PY
}

assert_old_traffic() {
  python3 - "$TEST_ROOT/state.json" <<'PY'
import json,sys
s=json.load(open(sys.argv[1])); assert s['assistant-agent']['traffic']=={'agent-old':100}; assert s['assistant-web']['traffic']=={'web-old':100}
PY
}

reset_case; export AGENT_IMAGE_PUSH_DIGEST=sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
if release_staged_services; then fail 'agent release must reject a digest that differs from the smoke/push receipt'; fi
assert_old_traffic
[[ ! -s "$STUB_SERVICE_UPDATE_CALLS" ]] || fail 'digest mismatch must fail before staging services'

reset_case; export AGENT_IMAGE_PUSH_DIGEST=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
release_staged_services || fail 'matching agent smoke/push digest should succeed'

reset_case; export FAIL_AGENT_BUILD=1
if release_staged_services; then fail 'agent image failure should stop before staging'; fi
assert_old_traffic

reset_case; export UNHEALTHY_AGENT=1
if release_staged_services; then fail 'unhealthy staged agent should stop before promotion'; fi
assert_old_traffic

reset_case; export UNHEALTHY_WEB=1
if release_staged_services; then fail 'web health failure should stop before promotion'; fi
assert_old_traffic

reset_case; export CANDIDATE_WEB_PROBE_FAIL=1
if release_staged_services; then fail 'tagged new web must fail closed when its old-agent probe fails'; fi
assert_old_traffic
[[ ! -s "$STUB_RELEASE_CALLS" ]] || fail 'a failed tagged candidate must not move traffic'

reset_case; export FAIL_AGENT_PROMOTE=1
if release_staged_services; then fail 'uncertain agent promotion result must restore the captured traffic map'; fi
assert_old_traffic

reset_case; export FAIL_WEB_PROMOTE=1
if release_staged_services; then fail 'uncertain first web promotion must restore captured traffic'; fi
assert_old_traffic

for invalid_callback in 'http://bot.bmson.com/api/oauth/google-calendar/callback' 'https://bot.bmson.com/api/oauth/google-calendar/callback,PRIVATE=replace' 'https://bot.bmson.com/wrong'; do
  reset_case; export GOOGLE_CALENDAR_OAUTH_CALLBACK_URL="$invalid_callback"
  if release_staged_services; then fail 'invalid Calendar callback must fail'; fi
  [[ ! -s "$STUB_SERVICE_UPDATE_CALLS" ]] || fail 'invalid Calendar callback mutated a service'
done

reset_case; export GOOGLE_CALENDAR_OAUTH_CALLBACK_URL='https://bot.bmson.com/api/oauth/google-calendar/callback'
release_staged_services || fail 'optional Calendar callback should stage the pair'

reset_case; export RELEASE_EMAIL_OBSERVER_WORKER_ENABLED=bogus
if release_staged_services; then fail 'invalid worker flag must fail before staging'; fi
assert_old_traffic

reset_case; export FINAL_NEW_PAIR_PROBE_FAIL=1
if release_staged_services; then fail 'new-web/new-agent probe failure must roll back both services'; fi
assert_old_traffic

reset_case; export RELEASE_MODULES=browser STALE_WORKER_IMAGE=1
if release_staged_services; then fail 'stale worker template image must block promotion'; fi
assert_old_traffic

reset_case; prepare_firestore_state
release_preflight_compatibility agent,web || fail 'Firestore contract metadata should pass preflight'
release_staged_services || fail 'Firestore compatible pair should promote cleanly'
python3 - "$STUB_SERVICE_UPDATE_CALLS" <<'PY'
import json,sys
updates=[json.loads(line) for line in open(sys.argv[1])]
web_updates=[x[x.index('--update-env-vars')+1] for x in updates if x[3]=='assistant-web']
assert len(web_updates)==2, web_updates
assert 'ASSISTANT_RELEASE_WRITES_PAUSED=true' in web_updates[0]
assert 'ASSISTANT_RELEASE_WRITES_PAUSED=false' in web_updates[1]
for env_str in web_updates:
    assert 'ASSISTANT_RELEASE_WORKFLOW_RUN_ID=12345' in env_str
    assert 'ASSISTANT_RELEASE_WORKFLOW_RUN_ATTEMPT=1' in env_str
    assert 'ASSISTANT_RELEASE_SOURCE_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' in env_str
PY

reset_case; prepare_firestore_state
python3 - "$TEST_ROOT/state.json" <<'PY'
import json,sys
p=sys.argv[1]; s=json.load(open(p))
for service in ('assistant-agent','assistant-web'):
    env=s[service]['env']; env['ESTIMATED_COST_APPROVAL_ENABLED']='true'; env['ESTIMATED_COST_PROVIDER_SOURCE_JSON']='{"sourceRelease":"old"}'
open(p,'w').write(json.dumps(s))
PY
release_preflight_compatibility agent,web || fail 'approvals-on pair should pass preflight'
release_staged_services >"$TEST_ROOT/approvals-on.log" || fail 'approvals-on pair should promote with approvals off'
grep -q 'Spending approvals are on in the serving release' "$TEST_ROOT/approvals-on.log" ||
  fail 'release must say approvals start off when they were on'
python3 - "$STUB_SERVICE_UPDATE_CALLS" <<'PY'
import json,sys
updates=[json.loads(line) for line in open(sys.argv[1])]
staged={x[3]:x[x.index('--update-env-vars')+1] for x in updates if '--image' in x}
assert set(staged)=={'assistant-agent','assistant-web'}, staged
for name,env_str in staged.items():
    items=env_str.split(',')
    assert 'ESTIMATED_COST_APPROVAL_ENABLED=false' in items, (name, env_str)
    assert 'ESTIMATED_COST_PROVIDER_SOURCE_JSON=' in items, (name, env_str)
PY

reset_case; prepare_firestore_state; export RELEASE_MODULES=browser RESUME_LIVE_PROBE_FAIL=1 FAIL_REPAUSE=1
if release_staged_services; then fail 'failed repause must stop automatic rollback'; fi

reset_case; prepare_firestore_state; export RESUME_LIVE_PROBE_FAIL=1 FAIL_RESUME_DRAIN=1
if release_staged_services; then fail 'failed drain after repause must stop automatic rollback'; fi

reset_case; prepare_firestore_state; export STUB_WEB_TIMEOUT_SECONDS=601
if release_staged_services; then fail 'uncapped old-web request timeout must fail closed'; fi
assert_old_traffic

reset_case; prepare_firestore_state; export STUB_WEB_TIMEOUT_MISSING=1
if release_staged_services; then fail 'missing old-web request timeout must fail closed'; fi
assert_old_traffic

export TAG=abc123
(
  export GITHUB_RUN_ID=37996499728 GITHUB_RUN_ATTEMPT=1
  first="$(release_traffic_tag_suffix)"
  export GITHUB_RUN_ATTEMPT=2
  second="$(release_traffic_tag_suffix)"
  [[ "$first" == 37996499728-1 && "$second" == 37996499728-2 ]] || fail 'reruns must use distinct traffic aliases'
)

bash "$ROOT/google-calendar-release-config.test.sh"
echo 'staged release protocol tests passed'
