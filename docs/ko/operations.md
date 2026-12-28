# Hostherd 운영

[English](../operations.md)

아래 명령은 `compose.yaml`과 `.env`가 있는 디렉터리(예: `/opt/hostherd`)에서 실행합니다.

## 중앙 서버 업데이트

```sh
docker compose pull
docker compose up -d
docker compose ps          # "healthy"가 될 때까지 기다립니다
curl -s https://hostherd.example.com/healthz
```

컨테이너를 교체하는 몇 초 동안 웹 콘솔과 MCP를 쓸 수 없습니다. 에이전트는 스스로 다시 연결하며, 대상 서버에서 실행 중이던 작업과 터미널은 계속 실행됩니다. 함께 들어 있는 Caddy를 쓰면 `docker compose pull`이 Caddy 이미지도 함께 업데이트합니다. 업데이트 시점을 직접 정하려면 `.env`의 `HOSTHERD_VERSION`으로 버전을 고정합니다. 데이터베이스 변경은 시작할 때 적용되므로, 이전 버전으로 되돌릴 가능성이 있으면 먼저 [백업](#백업과-복원)합니다.

### 자격 증명 보호가 적용되기 전 버전으로 되돌리기

새 버전은 OAuth 토큰과 세션을 SHA-256 해시로만 저장하고, 웹훅 주소와 서명 비밀은 데이터 디렉터리의 `secret-key`에 있는 키로 암호화합니다. 변환은 시작할 때 한 번 실행되며 기존 연결은 그대로 작동합니다. 변환된 데이터베이스에서도 이전 이미지는 정상적으로 시작하고 콘솔 로그인, 개인 토큰, 서버, 작업은 유지되지만 다음은 달라집니다.

- OAuth로 연결한 AI 클라이언트는 다시 로그인하고 승인해야 합니다.
- 웹훅은 주소(와 서명 비밀)를 다시 입력할 때까지 전송에 실패합니다.

다시 업데이트하면 그사이 만든 연결과 입력한 웹훅도 변환되고, 손대지 않은 웹훅은 다시 작동합니다. 업데이트 전에 만든 백업을 복원하면 두 문제 모두 생기지 않습니다. 업데이트 전 백업에는 변환 전의 원래 값이 남아 있으므로 안전하게 보관하거나 삭제합니다.

## 에이전트 업데이트

중앙 이미지마다 그에 맞는 서명된 에이전트 릴리스가 들어 있습니다. 새 에이전트가 있으면 서버 목록에 표시되며, 서버 메뉴의 **에이전트 업데이트**로 하나씩, **일괄 업데이트**로 여러 대를 한꺼번에 업데이트할 수 있습니다. 에이전트는 중앙에서 새 실행 파일을 받아, 설치할 때 받은 키로 서명을 확인한 뒤 스스로 재시작합니다. 실행 중인 작업과 터미널은 끝날 때까지 이전 실행기에서 유지됩니다.

### macOS 개인정보 보호 권한

맥에서 다른 앱을 조작하거나 화면을 캡처하거나 보호된 폴더를 읽는 명령에는 **시스템 설정 → 개인정보 보호 및 보안**의 권한(손쉬운 사용, 화면 및 시스템 오디오 녹음, 전체 디스크 접근 권한 등)이 필요합니다. macOS는 이 권한을 명령을 실행하는 프로그램에 줍니다. 에이전트 0.1.9부터 그 프로그램은 **Hostherd** 앱(`io.hostherd.app`)이며, 업데이트해도 같은 앱으로 인식되므로 권한마다 한 번만 허용하면 됩니다.

0.1.8 이하에서 업데이트한 뒤 한 번만 다음을 합니다.

1. 명령이 권한을 요청하면 **Hostherd**를 허용합니다. 요청 창이 뜨지 않으면 해당 권한 목록에서 **+**를 누르고 Command-Shift-G를 누른 뒤 `/opt/hostherd`를 입력하고 **Hostherd**를 고릅니다.
2. 이전 버전은 소문자 `hostherd`로, 버전마다 한 줄씩 표시됩니다. 업데이트 전에 시작한 작업은 이전 실행기에서 계속 돌며 그 줄의 권한을 쓰므로 끝날 때까지 기다리거나, 입력만 기다리며 멈춰 있는 작업이면 **작업**에서 중지합니다. 에이전트는 작업이 없는 이전 실행기를 1분쯤 안에 지웁니다. 그러면 `ls /opt/hostherd/releases`에 그 버전이 더 이상 나오지 않습니다.
3. 그런 다음 소문자 `hostherd` 줄을 모두 골라 **−**로 지웁니다. **Hostherd**는 남겨 둡니다.

권한이 켜져 있는데도 명령이 거부되면 그 목록에서 **Hostherd**를 지우고 1번처럼 다시 추가한 뒤 새 작업을 시작합니다. 명령을 실행하는 프로그램은 다음으로 확인합니다.

```sh
launchctl print "gui/$(id -u)/io.hostherd.runner.<버전>" | grep 'program ='
```

에이전트 0.1.12부터는 버전과 관계없이 경로가 `/opt/hostherd/app/Hostherd.app/Contents/MacOS/hostherd`여야 합니다. 다르면 에이전트가 실행기를 앱으로 옮기지 못한 것입니다. 에이전트는 시작할 때마다, 그 실행기에 실행 중인 작업이 없으면 다시 시도합니다.

업데이트는 이 앱을 바꾸지 않으므로 업데이트 뒤에 macOS가 다시 묻지 않아야 합니다. 다만 0.1.12로 올리는 업데이트는 앱의 위치를 옮기므로, **Hostherd**가 시스템 개인정보 보호 윈도우 선택기를 우회하도록 허용할지 묻는 창이 한 번 더 뜨면 허용합니다. macOS가 이 질문을 가끔 스스로 다시 할 수도 있고, 업데이트 뒤에 Hostherd가 백그라운드에서 실행될 수 있다는 알림은 계속 뜰 수 있습니다.

## 공개 주소 변경

연결된 에이전트는 중앙 서버에서 새 `PUBLIC_URL`을 받아 스스로 옮겨 갑니다. 에이전트는 새 주소가 설치 때 받은 키로 서명된 릴리스 목록을 제공하고 이어서 에이전트 연결까지 받아 준 뒤에만 주소를 바꿉니다. 그때까지는 이전 주소도 계속 동작하게 둡니다. 오타 등으로 새 주소가 확인되지 않으면 에이전트는 이전 주소를 유지하면서 나중에 다시 시도합니다. `PUBLIC_URL`을 바로잡고 재시작하면 됩니다. 0.1.8 이전 에이전트는 확인 없이 주소를 바꾸므로 먼저 업데이트합니다.

## 관리자 명령줄

이미지에는 Docker 호스트의 스크립트나 운영 봇이 쓸 수 있는 명령줄 도구가 들어 있습니다. 웹 비밀번호 없이 웹 콘솔의 관리자가 할 수 있는 일을 합니다.

```sh
docker compose exec hostherd node apps/server/dist/admin-cli.js servers
```

Docker만 쓴다면 `docker exec <컨테이너> node apps/server/dist/admin-cli.js …`로 실행합니다.

| 명령 | 하는 일 |
|---|---|
| `servers` | 모든 서버의 이름, ID, OS, 온라인 여부, 에이전트 버전, 업데이트 가능 여부 |
| `update-agent <이름 또는 ID> [--wait [초]]` | 에이전트 하나를 업데이트합니다. 여러 서버가 같은 이름을 쓰면 오류이므로 ID를 씁니다 |
| `update-all [--wait [초]]` | 온라인이면서 버전이 낮은 에이전트를 모두 업데이트합니다. 오프라인 서버는 목록에 표시하고 건너뜁니다 |
| `update-status` | 서버별 에이전트 버전, 오류, 마지막 업데이트 요청 |
| `api <METHOD> <경로> [본문]` | 그 밖의 관리자 API를 호출합니다. 예: `api GET '/api/jobs?limit=5'`. 본문은 JSON이며 `-`는 표준 입력에서 읽습니다 |

- `--wait`가 없으면 에이전트가 요청을 받아들인 시점에 성공으로 끝납니다. `--wait`를 쓰면(숫자를 생략하면 300초) 에이전트가 새 버전으로 다시 연결된 뒤에만 성공합니다.
- `--json`은 결과를 JSON으로 출력하고, 오류도 표준 오류에 JSON(`code`, `error`)으로 출력합니다. 종료 코드는 성공 0, 실패 1, 사용법 오류 2입니다.
- 비밀 값이 든 본문은 인자로 쓰지 말고 표준 입력으로 넘깁니다(`docker exec -i … api POST /api/webhooks - < body.json`). 토큰이나 서버 등록을 만들면 웹 콘솔처럼 비밀 값이 한 번 출력됩니다.
- 변경 작업은 감사 로그(`api GET /api/audit-events`)에 `local-cli`로 기록됩니다.
- 첫 관리자는 웹 콘솔에서만 만들 수 있습니다. 비밀번호를 바꾸려면 현재 비밀번호가 필요하고, 대화형 터미널은 쓸 수 없습니다.

명령줄 도구는 컨테이너 사용자만 열 수 있는 유닉스 소켓 `/home/node/.hostherd/admin.sock`(`ADMIN_SOCKET`)으로 중앙 서버와 통신합니다. 네트워크나 리버스 프록시로는 접근할 수 없습니다. 따라서 **이 호스트에서 `docker exec`를 실행할 수 있는 사람은 관리자와 같습니다**. 그 권한은 원래도 Hostherd의 모든 데이터를 다룰 수 있었습니다. 소켓 디렉터리를 다른 컨테이너에 마운트하지 마세요. 읽기 전용 루트 파일 시스템이나 다른 `user:` 설정 때문에 소켓을 만들 수 없으면, 중앙 서버는 로그를 남기고 명령줄 도구 없이 실행됩니다.

## 백업과 복원

모든 상태는 `hostherd-data` 볼륨에 있습니다. SQLite 데이터베이스, OAuth 키, 토큰, 작업 출력, 진행 중인 파일 전송이 포함됩니다. 가장 간단하게 일관된 백업을 만드는 방법은 컨테이너를 잠시 멈추는 것입니다.

```sh
mkdir -p -m 700 backups
docker compose stop
docker compose run --rm --no-deps --user root -v "$PWD/backups:/backup" hostherd \
  tar -czf /backup/hostherd-$(date +%Y%m%d-%H%M%S).tar.gz -C /data .
docker compose start
```

재시작 후 에이전트는 다시 연결하고, 그동안에도 원격 작업은 계속 실행됩니다. 백업에는 `secret-key`를 포함한 자격 증명이 들어 있으므로 안전한 곳에 보관합니다. 이 파일 없이 데이터베이스만 옮기면 웹훅 주소와 instaBox 키를 다시 입력해야 합니다. 함께 들어 있는 Caddy의 인증서(`hostherd-caddy-data`)는 Caddy가 다시 발급하므로 백업할 필요가 없습니다.

복원할 때는 컨테이너를 멈추고 볼륨 내용을 바꾼 뒤 다시 시작합니다.

```sh
docker compose stop
docker compose run --rm --no-deps --user root -v "$PWD/backups:/backup" hostherd \
  sh -c 'find /data -mindepth 1 -delete && tar -xzf /backup/hostherd-YYYYMMDD-HHMMSS.tar.gz -C /data --same-owner'
docker compose start
```

백업을 만든 버전과 같거나 더 새로운 Hostherd 버전으로 복원합니다.

## 데이터 보관 기간

| 데이터 | 보관 기간 |
|---|---|
| 끝난 작업과 출력 | 종료 후 30일. 시작한 지 24시간이 지난 대기·실행 중·결과 미확정 작업이나 터미널은 서버가 24시간 동안 연결되지 않으면 결과 유실로 마감한 뒤 30일간 보관합니다. 서버가 돌아와 작업을 보고하면 실제 상태로 바뀝니다. |
| MCP 요청 로그 | 7일 |
| 승인 처리 기록 | 30일 |
| 감사 기록 | 30일 |
| 리소스 지표 | 원본 48시간, 5분 요약 35일, 1시간 요약 400일 |
| `file_download`가 만든 다운로드 링크 | 완료 후 1시간 |

유효한 인증 정보가 없는 MCP 요청은 한 시간에 120건까지 하나씩 기록하고, 나머지는 건수를 담은 기록 하나로 합칩니다.

감사 기록은 아직 콘솔 화면이 없으며, 로그인한 브라우저에서 `/api/audit-events`로 볼 수 있습니다. 관리자 변경([관리자 명령줄](#관리자-명령줄)로 했으면 `local-cli`), 로그인(`login`), 1분 단위로 합친 로그인 실패(`login.failed`), OAuth 연결 승인(`oauth.approve`), MCP 클라이언트의 확인 창에서 항상 허용으로 바꾼 규칙(`rules.always-allow`), 에이전트 연결과 끊김을 남기며, 해당하는 경우 접속 주소·앱 이름·콜백 호스트를 함께 남깁니다. 비밀번호, 토큰, 입력한 사용자 이름은 저장하지 않습니다.

## 로그인과 비밀번호

- 한 주소에서 5분 안에 로그인을 10번 실패하면 잠시 기다려야 합니다. 전에 로그인한 적이 있는 브라우저는 별도 한도를 쓰므로 다른 곳의 실패에 영향을 받지 않습니다.
- 여러 주소에서 실패가 몰리면 이후의 실패 응답을 늦춥니다. 올바른 비밀번호는 계속 통합니다. 이때 새 브라우저에 로그인 시도가 많다는 안내가 나오면 잠시 후 다시 시도하거나, 전에 로그인한 브라우저를 사용합니다.
- **로그아웃**하면 그 브라우저의 OAuth 세션도 끝나므로, 전에 연결한 앱도 그 브라우저에서 새로 인증하려면 로그인이 필요합니다. 기존 연결은 계속 작동합니다.
- **설정 → 계정 → 비밀번호 변경**은 다른 브라우저를 모두 로그아웃합니다. **OAuth 연결과 개인 토큰도 모두 해제**를 선택하지 않으면 연결된 AI 클라이언트는 계속 작동합니다. 선택하면 모든 AI 클라이언트가 다시 연결할 때까지 멈추고 개인 토큰은 모두 삭제됩니다.

## 저장 공간

작업 출력에는 크기 제한이 없어 데이터 볼륨이 가득 찰 수 있습니다. Hostherd는 데이터베이스를 위해 예비 공간을 남깁니다. 기본값은 512 MiB이며, 볼륨의 5%가 이보다 작으면 5%입니다. 남은 공간이 예비 공간보다 적은 동안에는 다음과 같이 동작합니다.

- 새 작업·터미널 출력을 저장하지 않습니다. 출력은 각 대상 서버에 남아 있다가 공간이 생기면 자동으로 전송되므로 유실되지 않습니다. 작업은 계속 실행됩니다.
- `file_download`는 `STORAGE_LOW`로 거부되고, 진행 중이던 다운로드도 같은 오류로 실패합니다. 예비 공간을 쓰게 될 다운로드도 거부합니다.
- 대시보드에 경고가 표시되고, 장애 알림을 받는 웹훅에 한 번 알리며, `/healthz`에 `"storage": "low"`가 나옵니다.

남은 공간이 예비 공간보다 20% 많아지면 저장을 재개합니다. 다른 이유로 저장에 실패하면 `storage`가 `failing`이 되고 로그에 오류 코드가 남으며, 저장하지 못한 데이터는 다시 시도합니다. 두 경우 모두 `/healthz`는 `"status": "ok"`와 함께 `200`을 반환합니다. 컨테이너를 재시작하거나 롤백해도 공간이 생기지 않기 때문입니다. 모니터링에서는 `storage` 값을 확인하세요.

예비 공간을 바꾸려면 `.env`에 `DISK_RESERVE_MB`를 지정합니다(`0`이면 사용하지 않음).

## AI 클라이언트에서 사용하기

클라이언트를 연결한 뒤([install.md](install.md#7-mcp-클라이언트-연결) 참고) "web-prod-1의 디스크 사용량 확인해 줘", "nginx 오류 로그 마지막 50줄 보여 줘"처럼 평소 말로 요청하면 클라이언트가 아래 도구를 골라 씁니다. 모든 호출은 대상 서버에 등록된 OS 계정으로 실행되며 **요청 로그**에 남고, 명령은 **작업**에도 표시됩니다.

| 도구 | 하는 일 |
|---|---|
| `servers_list` | 등록된 서버의 ID, OS, 실행 계정, 연결 상태와 최근 CPU·메모리·디스크·부하를 보여 줍니다. |
| `server_metrics` | 최근 리소스 수집 값과 1시간~30일 범위의 요약을 보여 줍니다. |
| `job_start` | 작업 디렉터리에서 계정의 로그인 셸(Windows는 PowerShell)로 명령을 실행하고 작업 ID와 첫 출력을 돌려줍니다. 호출이 끝나도 작업은 계속 실행되며 기본 실행 시간 제한은 없습니다. |
| `jobs_list`, `job_status`, `job_output` | 작업 목록, 작업 상태, 저장된 전체 출력을 커서로 나눠 읽습니다. |
| `job_input`, `job_cancel` | 실행 중인 작업의 표준입력에 쓰거나(닫기 포함) 작업과 자식 프로세스를 중지합니다. |
| `file_list`, `file_read`, `file_search` | 디렉터리 목록, 파일을 페이지 단위로 읽기(텍스트, 바이너리는 base64), 텍스트 재귀 검색을 합니다. |
| `file_write`, `file_edit`, `file_delete` | 파일을 만들거나 바꾸고, 텍스트 한 곳을 정확히 바꾸고, 파일이나 디렉터리를 삭제합니다. |
| `image_read` | 저장된 PNG·JPEG 파일을 AI가 볼 수 있는 이미지로 돌려줍니다. 예: `job_start`로 헤드리스 브라우저를 실행해 찍은 스크린샷 |
| `file_upload`, `file_download`, `file_transfer_status`, `file_transfer_cancel` | ChatGPT에 첨부한 파일을 서버로 보내고, 서버 파일의 다운로드 링크(1시간 유효)를 만들고, 큰 전송을 추적하거나 취소합니다. |

호출이 **확인** 규칙에 걸리면([명령 승인](#명령-승인) 참고) 실행되지 않습니다. AI는 승인 링크가 담긴 `APPROVAL_REQUIRED` 결과를 받고, 링크를 사용자에게 보여 준 뒤 승인되면 같은 호출을 다시 보내라는 안내를 받습니다. MCP elicitation을 지원하는 클라이언트는 대신 **이번만 허용**, **항상 허용**, **거부** 중에서 바로 고르도록 묻습니다. 거부하면 `APPROVAL_DENIED`, **차단** 규칙에 걸리면 `COMMAND_BLOCKED`가 돌아오며, 두 경우 모두 AI는 다시 시도하거나 우회하지 말라는 안내를 받습니다.

## 명령 승인

**명령 승인**은 위험한 MCP 호출이 사람의 확인을 기다리게 합니다. 기본 규칙은 삭제(`rm`, `Remove-Item`, `file_delete` 등), 덮어쓰기(리다이렉션, 기존 파일을 바꾸는 `file_write`, `sed -i` 등), 디스크 포맷, 종료·재부팅, Docker·패키지 제거 등을 다룹니다. 규칙마다 **확인**, **허용**, **차단** 중 하나를 고르고, 명령 앞부분이나 정규식으로 사용자 규칙을 추가할 수 있습니다. 대상이 모두 **허용 폴더** 안에 있는 삭제·덮어쓰기는 확인 없이 실행합니다.

확인이 필요한 호출이면 AI가 승인 링크를 받습니다. 웹 콘솔(또는 웹훅 알림의 링크)에서 **이번만 허용**, **항상 허용**, **거부** 중에 고르면, AI가 같은 호출을 다시 보내 실행합니다. 요청에 표시하지 않은 내용이 있으면 함께 알려 줍니다. 잘린 명령의 전체 길이, 비밀 값으로 보여 가린 부분의 수, 명령이 설정하는 환경 변수 이름, 기록할 파일 내용의 크기와 SHA-256이 표시됩니다. 승인은 30분 안에 쓰지 않으면 만료됩니다. 페이지 위쪽의 **명령 승인** 스위치로 규칙을 잃지 않고 모든 확인을 끄고 켤 수 있습니다.

명령 승인은 명령 문자열을 분석해 실수를 막는 장치이며, 보안 경계가 아니고 우회될 수 있습니다. 서버에서 AI가 할 수 있는 일을 실제로 제한하려면 그 서버를 일반 OS 계정으로 등록합니다.

## 웹훅

**설정 → 알림**에서 Slack, Discord, Telegram, 또는 JSON `POST`를 받는 주소로 이벤트를 보냅니다.

- 승인 요청
- 2분 넘게 연결이 끊김, 다시 연결됨
- 에이전트 장애 보고, 또는 Hostherd 저장 공간 부족·저장 실패
- CPU·메모리·디스크 사용률 90% 이상
- 작업 실패

일반 웹훅에는 서명 비밀을 지정할 수 있으며, 그러면 Hostherd가 `X-Hostherd-Signature: sha256=<본문의 HMAC-SHA256>`을 보냅니다. **테스트**로 전송을 확인합니다. 주소와 서명 비밀은 암호화해 저장하며 다시 표시하지 않습니다.

## 에이전트 제거

웹 콘솔의 서버 메뉴에서 **등록 삭제**를 고르고 **대상 서버의 에이전트도 제거**를 선택합니다. 대상의 서비스·실행기·설정·작업 기록·실행 파일이 지워지고, 실행 중인 작업과 터미널은 종료됩니다. 서버가 온라인일 때만 선택할 수 있습니다. 제거에 실패해도 등록은 삭제되고, 화면에 수동 제거 명령이 표시됩니다.

오프라인 서버처럼 직접 제거할 때는 웹 콘솔에서 서버 등록을 삭제하고, 실행 중인 작업과 터미널을 먼저 종료한 뒤 대상에서 실행합니다.

Linux:

```sh
sudo systemctl stop hostherd-agent.service 'hostherd-runner-*.service'
sudo rm -f /etc/systemd/system/hostherd-agent.service /etc/systemd/system/hostherd-runner-*.service /etc/systemd/system/multi-user.target.wants/hostherd-*.service
sudo systemctl daemon-reload
sudo rm -rf /etc/hostherd /var/lib/hostherd /opt/hostherd
```

macOS:

```sh
sudo launchctl bootout system/io.hostherd.agent
for f in ~/Library/LaunchAgents/io.hostherd.runner.*.plist; do launchctl bootout "gui/$(id -u)/$(basename "$f" .plist)"; done
for f in /Library/LaunchDaemons/io.hostherd.runner.*.plist; do sudo launchctl bootout "system/$(basename "$f" .plist)"; done
rm -f ~/Library/LaunchAgents/io.hostherd.runner.*.plist
sudo rm -f /Library/LaunchDaemons/io.hostherd.agent.plist /Library/LaunchDaemons/io.hostherd.runner.*.plist
sudo rm -rf /etc/hostherd /var/lib/hostherd /opt/hostherd
```

Windows(관리자 권한 PowerShell):

```powershell
Stop-Service HostherdAgent; sc.exe delete HostherdAgent
Get-ScheduledTask -TaskPath '\Hostherd\' | ForEach-Object { Stop-ScheduledTask -InputObject $_; Unregister-ScheduledTask -InputObject $_ -Confirm:$false }
Remove-Item -Recurse -Force "$env:ProgramData\Hostherd", "$env:ProgramFiles\Hostherd"
```

이전 에이전트를 제거해야 같은 서버를 다시 등록할 수 있습니다. 남아 있으면 설치기가 `already enrolled`로 멈춥니다. 설치가 중간에 실패한 경우는 다릅니다. 표시된 원인을 해결하고 같은 명령을 다시 실행하면, 이미 받은 등록 정보로 이어서 설치합니다.

## 문제 해결

### 중앙 서버

```sh
docker compose ps
docker compose logs --tail 200 hostherd
curl -s http://127.0.0.1:3000/healthz
```

- **컨테이너가 `PUBLIC_URL must use HTTPS`로 종료됨**: `.env`에 `https://` 주소를 지정합니다.
- **로그인이나 저장이 출처 오류로 실패함**: `PUBLIC_URL`이 브라우저 주소와 정확히 같아야 하고, 프록시가 `Host`와 `X-Forwarded-Proto`를 전달해야 합니다.
- **터미널이나 실시간 갱신이 안 되고 에이전트가 연결됐다 끊김**: 리버스 프록시가 `/agent`, `/terminal/…`의 WebSocket 업그레이드를 전달하지 않거나 `/api/events`를 버퍼링하고 있습니다. [install.md](install.md#4-https)를 확인합니다.
- **새 출력이 보이지 않거나 다운로드가 거부됨**: `/healthz`의 `storage`가 `low`나 `failing`입니다. 데이터 볼륨의 공간을 확보합니다. [저장 공간](#저장-공간)을 참고합니다.
- **에이전트나 웹훅에 무슨 일이 있었는지 확인**: 컨테이너 로그에 에이전트 연결·끊김(종료 코드와 이유), 저장 실패, 전달하지 못한 웹훅, 파일 정리 실패가 한 줄씩 남습니다. 반복되는 줄은 1분에 하나로 제한합니다.
- **함께 들어 있는 Caddy로 HTTPS가 안 됨**: `docker compose logs caddy`에 인증서를 발급하지 못한 이유가 나옵니다. 대개 DNS 레코드가 아직 이 호스트를 가리키지 않거나, 80·443 포트가 막혀 있거나 다른 서비스가 쓰고 있는 경우입니다.

### 에이전트 오프라인

서버 상세 화면은 오프라인 서버의 상태 확인·재시작 명령을 보여 줍니다. 대상에서 실행합니다(네트워크가 끊겼다면 SSH나 클라우드·가상화 콘솔로 접속). 에이전트를 재시작해도 실행 중인 작업과 터미널은 멈추지 않습니다.

| OS | 상태·로그 | 재시작 |
|---|---|---|
| Linux | `sudo systemctl status hostherd-agent --no-pager`<br>`sudo journalctl -u hostherd-agent -n 50 --no-pager` | `sudo systemctl restart hostherd-agent` |
| macOS | `sudo launchctl print system/io.hostherd.agent`(상태와 마지막 종료 코드, 별도 로그 파일 없음) | `sudo launchctl kickstart -k system/io.hostherd.agent`, 내려간 경우 `sudo launchctl bootstrap system /Library/LaunchDaemons/io.hostherd.agent.plist` |
| Windows(관리자 권한 PowerShell) | `Get-Service HostherdAgent`, 시스템 이벤트 로그의 Service Control Manager 이벤트 | `Restart-Service HostherdAgent` |

에이전트 파일: Linux·macOS는 설정을 `/etc/hostherd`, 작업 기록을 `/var/lib/hostherd`, 실행 파일을 `/opt/hostherd`에 둡니다. Windows는 실행 파일을 `C:\Program Files\Hostherd`, 설정과 작업 기록을 `C:\ProgramData\Hostherd`에 둡니다.

실행기에 장애가 생기면 Linux·macOS에서는 몇 초 안에, Windows에서는 1분 안에 다시 시작됩니다. 그 실행기에서 실행 중이던 작업은 중단으로 표시됩니다.

대상이 `PUBLIC_URL`에 HTTPS로 접속할 수 있는지(`curl -sI https://hostherd.example.com/healthz`), 시계가 맞는지도 확인합니다.

## 직접 이미지 빌드

공식 이미지의 에이전트는 배포자의 키로 서명되어 있습니다. 직접 빌드하고 서명하려면 Ed25519 키를 만들고 외부에 노출되지 않게 백업해 둡니다.

```sh
openssl genpkey -algorithm ed25519 -out hostherd-signing.pem
chmod 600 hostherd-signing.pem
export AGENT_SIGNING_KEY_B64=$(base64 < hostherd-signing.pem | tr -d '\n')
```

macOS 에이전트에는 자체 서명 인증서가 붙은 키가 하나 더 필요합니다. macOS는 이 인증서로 다음 버전을 같은 프로그램으로 알아보므로, 업데이트해도 [개인정보 보호 권한](#macos-개인정보-보호-권한)이 유지됩니다. Apple 계정은 쓰지 않습니다. 이 파일도 백업해 둡니다. 인증서가 바뀌면 맥마다 권한을 한 번 더 허용해야 합니다.

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 10950 -subj '/CN=Hostherd macOS agent' \
  -addext basicConstraints=critical,CA:false -addext keyUsage=critical,digitalSignature \
  -addext extendedKeyUsage=critical,codeSigning \
  -keyout hostherd-macos.key -out hostherd-macos.crt
(umask 077; cat hostherd-macos.key hostherd-macos.crt > hostherd-macos.pem)
rm hostherd-macos.key hostherd-macos.crt
export MACOS_SIGNING_KEY_B64=$(base64 < hostherd-macos.pem | tr -d '\n')
```

맥을 쓰지 않는다면 이 키 없이 `--build-arg MACOS_ADHOC_SIGNING=1`로 빌드할 수 있습니다.

```sh
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  --secret id=AGENT_SIGNING_KEY_B64,env=AGENT_SIGNING_KEY_B64 \
  --secret id=MACOS_SIGNING_KEY_B64,env=MACOS_SIGNING_KEY_B64 \
  --build-arg APP_COMMIT=$(git rev-parse HEAD) \
  -t registry.example.com/hostherd:custom --push .
```

빌드하는 머신의 아키텍처 하나만 만들려면 `--platform`을 빼고 `--push` 대신 `--load`를 씁니다. 빌드는 타입 검사와 모든 테스트를 실행한 뒤 Linux·macOS·Windows용 에이전트를 컴파일하고 서명합니다. 두 키는 BuildKit secret으로만 전달되어 이미지에 남지 않으며, 릴리스 공개키만 `<PUBLIC_URL>/downloads/release.pub`로 공개됩니다.

에이전트는 설치할 때 받은 공개키를 신뢰하고 그 키로 서명된 업데이트만 받습니다. 기존 설치를 공식 이미지와 직접 빌드한 이미지 사이에서 바꾸거나 키를 바꾸면, 설치된 에이전트가 업데이트를 거부합니다. 같은 키를 계속 쓰거나 에이전트를 제거한 뒤 다시 설치합니다. `compose.yaml`의 `image:`를 직접 빌드한 이미지로 바꿉니다.
