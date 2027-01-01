#!/usr/bin/env python3
"""
8개 지역 날씨 데이터 수집 스크립트 (안정화/고속 병렬 수집 리팩토링 버전)

주요 특징:
1. 공공데이터포털 serviceKey 이중 인코딩 방지 (unquote 처리 후 params 전달)
2. 전체 수집 제한시간(TIME_BUDGET) 안에서만 호출·재시도 및 ThreadPoolExecutor 8개 지역 동시 수집
3. API 호출 실패 시 기존 weather.json 유효 데이터 100% 보존 (Fallback)
4. 실패 시 불필요한 쿨다운 방지를 위한 유효 시각 유지
5. 양평 주간예보 및 7대 API 실시간 진단 연동
"""

import json
import math
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import unquote
from concurrent.futures import ThreadPoolExecutor, as_completed

# Windows 콘솔 인코딩 호환성 설정
if sys.stdout and hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

import requests

# ============================================================
# 환경 변수 로드 및 인증키 정제
# ============================================================
try:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(__file__), '..', '.env'))
except ImportError:
    pass

RAW_API_KEY = os.environ.get('DATA_GO_KR_KEY', '').strip()
if not RAW_API_KEY:
    print("ERROR: DATA_GO_KR_KEY 환경변수가 설정되지 않았습니다.")
    sys.exit(1)

# 공공데이터포털 키는 decoding 키(unquoted) 상태로 requests params에 전달해야 이중 인코딩이 발생하지 않음
API_KEY = unquote(RAW_API_KEY)

KMA_API_HUB_KEY = os.environ.get('KMA_API_HUB_KEY', '').strip()
if KMA_API_HUB_KEY:
    print("INFO: KMA_API_HUB_KEY 확인됨 - 기상청 API 허브 실시간 강수 관측 연동 활성화")

# ============================================================
# 상수 및 설정 (8개 지역)
# ============================================================
# kma_stn: 기상청 API 허브 AWS 지점번호 (stn_inf.php?inf=AWS 로 지역 주소 확인 후 지정)
#   양평 202 양평읍 · 경산 827 중방동 · 사천 917 용현면 · 함안 920 가야읍
#   성주 810 성주읍 · 세종 239 새롬동 · 계룡 636 신도안면 · 임실 244 임실읍
LOCATIONS = {
    '양평': {'nx': 70, 'ny': 126, 'station': '양평읍',   'fallback_station': '가평읍', 'alert_region': '양평', 'sub_region': '서부', 'province': '경기도',   'wrn_stn': '109', 'kma_stn': '202'},
    '경산': {'nx': 92, 'ny': 91,  'station': '시지동',   'fallback_station': '만촌동', 'alert_region': '경산', 'province': '경상북도', 'wrn_stn': '143', 'kma_stn': '827'},
    '사천': {'nx': 81, 'ny': 72,  'station': '사천읍',   'fallback_station': '향촌동', 'alert_region': '사천', 'province': '경상남도', 'wrn_stn': '159', 'kma_stn': '917'},
    '함안': {'nx': 87, 'ny': 78,  'station': '가야읍',   'fallback_station': '내서읍', 'alert_region': '함안', 'province': '경상남도', 'wrn_stn': '159', 'kma_stn': '920'},
    '성주': {'nx': 85, 'ny': 92,  'station': '성주군',   'fallback_station': '다사읍', 'alert_region': '성주', 'province': '경상북도', 'wrn_stn': '143', 'kma_stn': '810'},
    '세종': {'nx': 65, 'ny': 104, 'station': '아름동',   'fallback_station': '조치원읍', 'alert_region': '세종', 'sub_region': '북부', 'province': '세종',    'wrn_stn': '133', 'kma_stn': '239'},
    '계룡': {'nx': 66, 'ny': 100, 'station': '엄사면',   'fallback_station': '논산',   'alert_region': '계룡', 'province': '충청남도', 'wrn_stn': '133', 'kma_stn': '636'},
    '임실': {'nx': 67, 'ny': 85,  'station': '임실읍',   'fallback_station': '삼천동', 'alert_region': '임실', 'province': '전북',     'wrn_stn': '146', 'kma_stn': '244'},
}

LOCATION_ORDER = ['양평', '경산', '사천', '함안', '성주', '세종', '계룡', '임실']
KST = timezone(timedelta(hours=9))

BASE_WEATHER = "https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0"
BASE_AIR = "https://apis.data.go.kr/B552584/ArpltnInforInqireSvc"
BASE_ALERT = "https://apis.data.go.kr/1360000/WthrWrnInfoService"
BASE_MID = "https://apis.data.go.kr/1360000/MidFcstInfoService"

# 주간예보용 중기예보 구역: (중기기온 = 시·군, 중기육상 = 광역)
#   11B00000 서울·인천·경기 · 11C20000 대전·세종·충남 · 11F10000 전북 · 11H10000 대구·경북 · 11H20000 부산·울산·경남
MID_REGIONS = {
    '양평': ('11B20503', '11B00000'),
    '경산': ('11H10703', '11H10000'),
    '사천': ('11H20402', '11H20000'),
    '함안': ('11H20603', '11H20000'),
    '성주': ('11H10605', '11H10000'),
    '세종': ('11C20404', '11C20000'),
    '계룡': ('11C20403', '11C20000'),
    '임실': ('11F10402', '11F10000'),
}
HOURLY_HOURS = 36   # 시간대별 예보 저장 시간. 화면은 24시간만 쓰고, 나머지는 갱신이 늦어질 때를 위한 여유분

REQUEST_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 weather-dashboard/2.0',
    'Accept': 'application/json, text/plain, */*',
}

session = requests.Session()

# 정상 응답은 99%가 5초 이내이므로, 그 이상 걸리는 호출은 오래 붙잡지 않고 끊는다.
CALL_TIMEOUT = (5.0, 10.0)   # (연결, 읽기) 초
MAX_ATTEMPTS = 2             # 호출당 최대 시도 횟수
RETRY_WAIT = 1.0
RETRY_STATUS = {500, 502, 503, 504, 520, 522, 524}

# 전체 수집 제한시간(초). 초과하면 남은 호출은 건너뛰고 받은 데이터 + 기존 데이터로 저장한다.
# 워크플로의 timeout-minutes(3분)보다 먼저 끝나야 기존 데이터 유지 처리가 실행된다.
TIME_BUDGET = 90.0
_deadline = float('inf')     # main() 시작 시 설정

def http_get(url, params, attempts=None, timeout=None, deadline=None):
    """제한시간 안에서만 재시도하는 GET. 끝내 실패하면 requests 예외를 던진다."""
    attempts = attempts or MAX_ATTEMPTS
    for attempt in range(1, attempts + 1):
        remaining = (deadline or _deadline) - time.monotonic()
        if remaining <= 0:
            raise requests.Timeout('전체 수집 제한시간 초과')
        is_last = attempt == attempts
        try:
            resp = session.get(url, params=params, headers=REQUEST_HEADERS,
                               timeout=tuple(min(t, remaining) for t in (timeout or CALL_TIMEOUT)))
            if resp.status_code not in RETRY_STATUS or is_last:
                return resp
        except (requests.Timeout, requests.ConnectionError):
            if is_last:
                raise
        time.sleep(RETRY_WAIT)

def log_api_failure(label, reason):
    # 예외 메시지에는 인증키가 포함된 URL이 들어있으므로 예외 종류만 남긴다.
    print(f"  [API 실패] {label}: {reason}")

SERVICE_STATS = {}

def record_stat(service_name, is_ok):
    if not service_name:
        return
    st = SERVICE_STATS.setdefault(service_name, {'ok': 0, 'fail': 0})
    if is_ok:
        st['ok'] += 1
    else:
        st['fail'] += 1

# ============================================================
# API 호출 코어 헬퍼
# ============================================================
def safe_api_get(url, params, service_name=None, **http_opts):
    req_params = {'serviceKey': API_KEY}
    req_params.update(params)

    label = service_name or url.rsplit('/', 1)[-1]
    try:
        resp = http_get(url, req_params, **http_opts)
        if resp.status_code != 200:
            log_api_failure(label, f"HTTP {resp.status_code}")
            record_stat(service_name, False)
            return None

        try:
            data = resp.json()
            header = (data.get('response', {}) or {}).get('header', {}) or {}
            rc = str(header.get('resultCode', ''))
            if rc in ('00', '03'):
                record_stat(service_name, True)
                return data
            else:
                log_api_failure(label, f"resultCode={rc}")
                record_stat(service_name, False)
                return None
        except (json.JSONDecodeError, AttributeError):
            log_api_failure(label, "JSON 파싱 실패")
            record_stat(service_name, False)
            return None

    except requests.RequestException as e:
        log_api_failure(label, type(e).__name__)
        record_stat(service_name, False)
        return None

# ============================================================
# 시간 및 변환 헬퍼
# ============================================================
def get_latest_vilage_base(now_time):
    check = (now_time - timedelta(minutes=15)).strftime('%H%M')
    base_times = ['0200', '0500', '0800', '1100', '1400', '1700', '2000', '2300']
    selected = None
    for bt in base_times:
        if bt <= check:
            selected = bt
    if selected is None:
        return (now_time - timedelta(days=1)).strftime('%Y%m%d'), '2300'
    return now_time.strftime('%Y%m%d'), selected

def get_ultra_fcst_base(now_time):
    check = now_time - timedelta(minutes=45)
    return check.strftime('%Y%m%d'), check.strftime('%H') + '00'

def get_ncst_base(now_time):
    check = now_time - timedelta(minutes=40)
    return check.strftime('%Y%m%d'), check.strftime('%H') + '00'

def wind_dir_text(deg):
    try:
        deg = float(deg)
    except (ValueError, TypeError):
        return '-'
    dirs = ['북풍', '북북동풍', '북동풍', '동북동풍', '동풍', '동남동풍', '남동풍', '남남동풍',
            '남풍', '남남서풍', '남서풍', '서남서풍', '서풍', '서북서풍', '북서풍', '북북서풍']
    return dirs[round(deg / 22.5) % 16]

_NUM_RE = re.compile(r'-?\d+(?:\.\d+)?')

def _parse_category_amount(value, none_words):
    """기상청 범주형 강수/적설 값 → (수치, '이상' 범주 여부)

    지원 표기 (단위 mm/cm, 소수점 유무 무관):
      '강수없음'/'적설없음' → 0
      '1mm 미만'            → 0.5 (경계값의 절반)
      '2.5mm'               → 2.5
      '30.0~50.0mm', '30~50mm', '30.0mm~50.0mm' → 40.0 (구간 중간값)
      '50.0mm 이상'         → 50.0 (is_over=True)
    """
    if value is None:
        return 0.0, False
    s_val = str(value).strip()
    if s_val in ('', '-') or s_val in none_words:
        return 0.0, False
    nums = [float(n) for n in _NUM_RE.findall(s_val)]
    if not nums:
        return 0.0, False
    if '미만' in s_val:
        v = nums[0] / 2
    elif '~' in s_val and len(nums) >= 2:
        v = (nums[0] + nums[1]) / 2
    else:
        v = nums[0]
    if v <= 0:  # 결측값(-998.9 등) 및 0 처리
        return 0.0, False
    return round(v, 1), ('이상' in s_val)

def parse_rain_val(value):
    return _parse_category_amount(value, ('강수없음',))[0]

def parse_snow_val(value):
    """단기예보 신적설(SNO) 범주값 → (cm, '이상' 범주 여부)"""
    return _parse_category_amount(value, ('적설없음',))

PTY_SNOW = {3, 7}        # 눈, 눈날림
PTY_MIXED = {2, 6}       # 비/눈, 빗방울/눈날림
PTY_RAIN = {1, 4, 5}     # 비, 소나기, 빗방울

def classify_precip_type(ptys, has_snow_amount=False):
    """시각별 PTY 목록 → '비' / '비/눈' / '눈'

    PTY가 없는(0) 시각은 판단에서 제외하고, 신적설(SNO) 예보가 있으면 눈이 섞인 것으로 본다.
    """
    known = [p for p in ptys if p in PTY_SNOW | PTY_MIXED | PTY_RAIN]
    if known and all(p in PTY_SNOW for p in known):
        return '눈'
    if not known and has_snow_amount:
        return '눈'
    if has_snow_amount or any(p in PTY_SNOW | PTY_MIXED for p in known):
        return '비/눈'
    return '비'

def format_snow_text(amount, is_over=False):
    if not amount or amount <= 0:
        return ''
    if amount < 1.0:
        return '1cm 미만'
    return f"{round(amount, 1)}cm{' 이상' if is_over else ''}"

def sky_pty_to_text(sky, pty):
    try: pty = int(pty)
    except (ValueError, TypeError): pty = 0
    pty_map = {1: '비', 2: '비/눈', 3: '눈', 4: '소나기', 5: '빗방울', 6: '빗방울/눈날림', 7: '눈날림'}
    if pty in pty_map:
        return pty_map[pty]
    try: sky = int(sky)
    except (ValueError, TypeError): return '-'
    return {1: '맑음', 3: '구름많음', 4: '흐림'}.get(sky, '-')

def calc_feels_like(temp_str, reh_str, wsd_str, month):
    try: t = float(temp_str)
    except (ValueError, TypeError): return '-'
    try: h = float(reh_str)
    except (ValueError, TypeError): h = 50.0
    try: w = float(wsd_str)
    except (ValueError, TypeError): w = 0.0

    v_kmh = w * 3.6
    if (month in [10, 11, 12, 1, 2, 3, 4] or t <= 10.0) and t <= 10.0 and v_kmh >= 4.68:
        fl = 13.12 + 0.6215 * t - 11.37 * (v_kmh ** 0.16) + 0.3965 * t * (v_kmh ** 0.16)
        return f"{fl:.1f}"
    if (month in [5, 6, 7, 8, 9] or t >= 20.0) and t >= 20.0:
        tw = (t * math.atan(0.151977 * ((h + 8.313659) ** 0.5)) +
              math.atan(t + h) - math.atan(h - 1.676331) +
              0.00391838 * (h ** 1.5) * math.atan(0.023101 * h) - 4.686035)
        fl = -0.2442 + 0.55399 * tw + 0.45535 * t - 0.0022 * (tw ** 2) + 0.00278 * tw * t + 3.0
        return f"{fl:.1f}"
    return f"{t:.1f}"

def calc_pm_grade(val_str, grade_str, is_pm25=False):
    t = {'1': '좋음', '2': '보통', '3': '나쁨', '4': '매우나쁨'}.get(str(grade_str), '')
    if t: return t
    try:
        v = float(val_str)
        if not is_pm25:
            if v <= 30: return '좋음'
            if v <= 80: return '보통'
            if v <= 150: return '나쁨'
            return '매우나쁨'
        else:
            if v <= 15: return '좋음'
            if v <= 35: return '보통'
            if v <= 75: return '나쁨'
            return '매우나쁨'
    except (ValueError, TypeError):
        return '-'

# ============================================================
# API 수집 함수군
# ============================================================
def fetch_ncst(nx, ny, now_time):
    bd, bt = get_ncst_base(now_time)
    data = safe_api_get(f"{BASE_WEATHER}/getUltraSrtNcst", {
        'pageNo': '1', 'numOfRows': '100', 'dataType': 'JSON',
        'base_date': bd, 'base_time': bt, 'nx': str(nx), 'ny': str(ny)
    }, service_name='기상청 초단기실황')
    res = {}
    if data:
        try:
            items = data['response']['body']['items']['item']
            for it in items:
                res[it['category']] = it['obsrValue']
        except (KeyError, TypeError):
            pass
    return res

def fetch_ultra_fcst(nx, ny, now_time):
    bd, bt = get_ultra_fcst_base(now_time)
    data = safe_api_get(f"{BASE_WEATHER}/getUltraSrtFcst", {
        'pageNo': '1', 'numOfRows': '1000', 'dataType': 'JSON',
        'base_date': bd, 'base_time': bt, 'nx': str(nx), 'ny': str(ny)
    }, service_name='기상청 초단기예보')
    if data:
        try:
            return data['response']['body']['items']['item']
        except (KeyError, TypeError):
            pass
    return []

def fetch_vilage_fcst(nx, ny, now_time, today_str, max_days=1):
    """단기예보 항목 (오늘 ~ 오늘+max_days 일). 기본값 1 = 오늘·내일"""
    bd, bt = get_latest_vilage_base(now_time)
    data = safe_api_get(f"{BASE_WEATHER}/getVilageFcst", {
        'pageNo': '1', 'numOfRows': '1000', 'dataType': 'JSON',
        'base_date': bd, 'base_time': bt, 'nx': str(nx), 'ny': str(ny)
    }, service_name='기상청 단기예보')
    items = []
    if data:
        try:
            items = data['response']['body']['items']['item']
        except (KeyError, TypeError):
            pass

    tmn_exists = any(i.get('category') == 'TMN' and i.get('fcstDate') == today_str for i in items)
    tmx_exists = any(i.get('category') == 'TMX' and i.get('fcstDate') == today_str for i in items)

    if (not tmn_exists or not tmx_exists) and bt != '0200':
        early_data = safe_api_get(f"{BASE_WEATHER}/getVilageFcst", {
            'pageNo': '1', 'numOfRows': '1000', 'dataType': 'JSON',
            'base_date': today_str, 'base_time': '0200', 'nx': str(nx), 'ny': str(ny)
        }, service_name='기상청 단기예보(새벽)')
        if early_data:
            try:
                early_items = early_data['response']['body']['items']['item']
                items.extend(early_items)
            except (KeyError, TypeError):
                pass

    wanted = {(now_time.date() + timedelta(days=d)).strftime('%Y%m%d') for d in range(max_days + 1)}
    return [i for i in items if i.get('fcstDate') in wanted]

DUST_BUDGET = 60.0          # 미세먼지 재시도에 쓰는 최대 시간(초)
DUST_TIMEOUT = (5.0, 5.0)   # 정상이면 99%가 2초 안에 응답하므로 짧게 끊고 다시 요청한다
DUST_RETRY_WAIT = 2.0

def _request_dust(station, dust_deadline):
    """측정소 1곳 호출 → 측정값. 점검 등으로 값이 없으면 {}, 응답을 못 받으면 None."""
    if dust_deadline <= time.monotonic():
        return None
    data = safe_api_get(f"{BASE_AIR}/getMsrstnAcctoRltmMesureDnsty", {
        'returnType': 'json', 'stationName': station,
        'dataTerm': 'DAILY', 'ver': '1.3', 'numOfRows': '1'
    }, service_name='에어코리아 미세먼지', attempts=1, timeout=DUST_TIMEOUT, deadline=dust_deadline)
    if not data:
        return None
    try:
        it = data['response']['body']['items'][0]
        p10, p25 = it.get('pm10Value'), it.get('pm25Value')
    except (KeyError, TypeError, IndexError, AttributeError):
        return {}
    if p10 in (None, '-', ''):
        return {}
    return {
        'pm10': str(p10),
        'pm10_grade': calc_pm_grade(p10, it.get('pm10Grade', ''), is_pm25=False),
        'pm25': str(p25) if p25 is not None else '-',
        'pm25_grade': calc_pm_grade(p25, it.get('pm25Grade', ''), is_pm25=True)
    }

def fetch_dust_observations():
    """지역별 미세먼지 수집 → {지역명: 측정값}. 응답을 못 받은 지역만 제한시간까지 다시 요청한다."""
    started = time.monotonic()
    dust_deadline = min(_deadline, started + DUST_BUDGET)
    result = {}
    no_value = set()     # 1차 측정소가 점검 등으로 값이 없는 지역 → 예비 측정소만 요청

    def _collect(name, attempt):
        station, fallback = LOCATIONS[name]['station'], LOCATIONS[name].get('fallback_station')
        # 응답이 없으면 1차 측정소를 먼저 재시도하고, 3회차부터는 예비 측정소와 번갈아 요청
        if name not in no_value and not (fallback and attempt >= 3 and attempt % 2):
            res = _request_dust(station, dust_deadline)
            if res != {}:
                return res and {**res, 'is_fallback': False, 'station_used': station, 'primary_station': station}
            no_value.add(name)
        res = _request_dust(fallback, dust_deadline) if fallback else {}
        if res:
            return {**res, 'is_fallback': True, 'station_used': fallback, 'primary_station': station}
        return {} if res == {} and name in no_value else None

    attempt = 0
    missing = list(LOCATIONS)
    while missing:
        if attempt:
            if dust_deadline - time.monotonic() <= DUST_RETRY_WAIT:
                break
            time.sleep(DUST_RETRY_WAIT)
        attempt += 1
        with ThreadPoolExecutor(max_workers=len(missing)) as ex:
            for name, res in zip(missing, ex.map(lambda n: _collect(n, attempt), missing)):
                if res is not None:
                    result[name] = res
        missing = [n for n in missing if n not in result]

    got = [n for n in LOCATIONS if result.get(n)]
    print(f"  [미세먼지] {len(got)}/{len(LOCATIONS)}개 지역 수집 (요청 {attempt}회차, {time.monotonic() - started:.1f}초, "
          f"예비 측정소: {', '.join(n for n in got if result[n]['is_fallback']) or '없음'}, "
          f"못 받음: {', '.join(n for n in LOCATIONS if n not in got) or '없음'})")
    return result

KMA_HUB_URL = "https://apihub.kma.go.kr/api/typ01/cgi-bin/url/nph-aws2_min"
HUB_BUDGET = 60.0        # 관측소 값 재시도에 쓰는 최대 시간(초)
HUB_RETRY_WAIT = 3.0
HUB_WORKERS = 3          # 지점별 재요청의 동시 호출 수

def _hub_num(v):
    try:
        f = float(v)
        return f if f > -50 else None    # -99.x 는 결측
    except (ValueError, TypeError):
        return None

def _request_hub(stn, hub_deadline):
    """허브 1회 호출 → {지점번호: 관측값}. stn='0'이면 전체 지점. 응답을 못 받으면 None."""
    remaining = hub_deadline - time.monotonic()
    if remaining <= 0:
        return None
    try:
        resp = session.get(KMA_HUB_URL, headers=REQUEST_HEADERS,
                           params={'stn': stn, 'disp': '1', 'help': '0', 'authKey': KMA_API_HUB_KEY},
                           timeout=tuple(min(t, remaining) for t in CALL_TIMEOUT))
    except requests.RequestException as e:
        log_api_failure('기상청 API 허브', type(e).__name__)
        return None
    if resp.status_code != 200:
        log_api_failure('기상청 API 허브', f"HTTP {resp.status_code}")
        return None

    rows = {}
    for line in resp.content.decode('euc-kr', 'replace').splitlines():
        parts = [p.strip() for p in line.split(',')]
        if line.startswith('#') or len(parts) < 14 or not parts[1].isdigit():
            continue
        rows[str(int(parts[1]))] = {
            'time': parts[0],
            'temp': _hub_num(parts[8]),
            'wind_deg': _hub_num(parts[6]),
            'wind_speed': _hub_num(parts[7]),
            'rn_day': _hub_num(parts[13])
        }
    if not rows:
        log_api_failure('기상청 API 허브', '관측 자료 없음')
    return rows

def fetch_hub_observations(stn_ids):
    """관측소 실측값 수집. 전체 지점을 1건으로 받고, 응답이 없으면 같은 요청을 제한시간까지 반복한다.
    응답은 왔는데 빠진 지점이 있을 때만 그 지점을 개별 요청한다."""
    if not KMA_API_HUB_KEY:
        return {}
    started = time.monotonic()
    hub_deadline = min(_deadline, started + HUB_BUDGET)
    obs = {}
    answered = set()     # 개별 요청에 응답한 지점 (기온이 결측이어도 더 요청하지 않음)
    attempt = 0
    use_batch = True
    while True:
        missing = [s for s in stn_ids if s not in answered and obs.get(s, {}).get('temp') is None]
        if not missing:
            break
        if attempt:
            if hub_deadline - time.monotonic() <= HUB_RETRY_WAIT:
                break
            time.sleep(HUB_RETRY_WAIT)
        attempt += 1
        if use_batch:
            rows = _request_hub('0', hub_deadline)
            use_batch = rows is None
            rows = rows or {}
        else:
            rows = {}
            with ThreadPoolExecutor(max_workers=HUB_WORKERS) as ex:
                for r in ex.map(lambda s: _request_hub(s, hub_deadline), missing):
                    rows.update(r or {})
            answered.update(s for s in missing if s in rows)
            use_batch = True
        for s in missing:
            if s in rows:
                obs[s] = rows[s]

    got = [s for s in stn_ids if obs.get(s, {}).get('temp') is not None]
    times = sorted({obs[s]['time'] for s in got})
    print(f"  [관측소 실측] {len(got)}/{len(stn_ids)}개 지점 수집 "
          f"(요청 {attempt}회차, {time.monotonic() - started:.1f}초, 관측시각 {', '.join(times) or '-'})")
    return obs

def fetch_dust_alerts():
    """미세먼지 경보 → (지역별 경보, 확인 성공 여부)"""
    alerts_by_loc = {ln: [] for ln in LOCATIONS}
    data = safe_api_get("https://apis.data.go.kr/B552584/UlfptcaAlarmInqireSvc/getUlfptcaAlarmInfo", {
        'returnType': 'json', 'year': str(datetime.now(KST).year),
        'numOfRows': '100', 'pageNo': '1'
    }, service_name='에어코리아 미세먼지경보')

    if not data:
        return alerts_by_loc, False
    try:
        items = ((data.get('response') or {}).get('body') or {}).get('items') or []
        for item in items:
            clear_date = str(item.get('clearDate', '') or '').strip()
            if clear_date and clear_date not in ('None', '-'):
                continue
            dist = str(item.get('districtName', '') or '').strip()
            move = str(item.get('moveName', '') or '').strip()
            code = str(item.get('itemCode', '') or '').strip()
            gbn = str(item.get('issueGbn', '') or '').strip()
            alert_name = f"{code} {gbn}" if code and gbn else "미세먼지 경보"

            for loc_name, cfg in LOCATIONS.items():
                prov = cfg.get('province', '')
                region = cfg.get('alert_region', '')
                prov_match = (prov in dist or dist in prov or (prov == '전북' and '전북' in dist))
                region_match = (region in move or move in region or dist in region or region in dist)
                if prov_match and region_match:
                    alerts_by_loc[loc_name].append({
                        'name': alert_name, 'status': '발효중', 'effective_time': '',
                        'is_new': False, 'value': str(item.get('issueVal', '') or '').strip()
                    })
    except Exception as e:
        log_api_failure('에어코리아 미세먼지경보', f"응답 해석 실패 ({type(e).__name__})")
        return {ln: [] for ln in LOCATIONS}, False
    return alerts_by_loc, True

def fetch_alerts():
    """기상특보 → (지역별 특보, 확인 성공 여부)"""
    alerts_by_loc = {ln: [] for ln in LOCATIONS}
    now = datetime.now(KST)
    today_str = now.strftime('%Y%m%d')
    from_str = (now - timedelta(days=2)).strftime('%Y%m%d')

    alert_types = [
        '폭염중대경보', '폭염경보', '폭염주의보', '호우경보', '호우주의보',
        '열대야주의보', '강풍경보', '강풍주의보', '태풍경보', '태풍주의보',
        '대설경보', '대설주의보', '한파경보', '한파주의보', '건조경보', '건조주의보',
        '황사경보', '황사주의보'
    ]

    data = safe_api_get(f"{BASE_ALERT}/getWthrWrnMsg", {
        'pageNo': '1', 'numOfRows': '15', 'dataType': 'JSON',
        'stnId': '108', 'fromTmFc': from_str, 'toTmFc': today_str
    }, service_name='기상청 기상특보')

    if not data:
        return alerts_by_loc, False
    try:
        items = (((data.get('response') or {}).get('body') or {}).get('items') or {}).get('item') or []
        if isinstance(items, dict): items = [items]
        if not items: return alerts_by_loc, True

        latest_item = max(items, key=lambda it: str(it.get('tmFc', '')))
        t6_text = (latest_item.get('t6', '') or '').replace('\r', '')

        for loc_name, cfg in LOCATIONS.items():
            region_kw = cfg['alert_region']
            for line in t6_text.split('\n'):
                if region_kw in line:
                    for at in alert_types:
                        if at in line and not any(a['name'] == at for a in alerts_by_loc[loc_name]):
                            alerts_by_loc[loc_name].append({
                                'name': at, 'status': '발효중', 'effective_time': '', 'is_new': False
                            })
    except Exception as e:
        log_api_failure('기상청 기상특보', f"응답 해석 실패 ({type(e).__name__})")
        return {ln: [] for ln in LOCATIONS}, False
    return alerts_by_loc, True

def combine_alerts(fetched, existing_data, now_iso):
    """기상특보와 미세먼지 경보를 합친다 → (지역별 특보, 확인 상태)
    확인에 실패하면 해제됐는지 알 수 없으므로, 이전 특보에 마지막 확인 시각(checked_at)을 붙여 남긴다.
    fetched: {'weather' 또는 'dust': (지역별 특보, 확인 성공 여부)}"""
    prev = existing_data or {}
    combined = {name: [] for name in LOCATION_ORDER}
    check = {}
    for kind, (by_loc, ok) in fetched.items():
        prev_checked = (prev.get('alert_check') or {}).get(kind) or {}
        checked_at = now_iso if ok else prev_checked.get('checked_at') or prev.get('updated_at')
        check[kind] = {'ok': ok, 'checked_at': checked_at}
        for name in LOCATION_ORDER:
            if ok:
                found = by_loc.get(name, [])
            else:
                kept = ((prev.get('locations') or {}).get(name) or {}).get('alerts') or []
                found = [{**a, 'checked_at': checked_at} for a in kept
                         if isinstance(a, dict) and is_dust_alert(a) == (kind == 'dust')]
            names = {a.get('name') for a in combined[name]}
            combined[name] += [a for a in found if a.get('name') not in names]
    return combined, check

def is_dust_alert(alert):
    name = alert.get('name', '')
    return 'PM' in name or '미세먼지' in name

def short_time(iso, today_iso):
    """'2027-01-02T06:03:…' → '06:03' (오늘이 아니면 '01.01 06:03')"""
    day = '' if iso[:10] == today_iso[:10] else iso[5:10].replace('-', '.') + ' '
    return day + iso[11:16]

# ============================================================
# 데이터 결합 및 개황 처리
# ============================================================
def get_period_overviews(now_time, today_str, ncst, u_items, v_items):
    current_hour = now_time.hour
    is_morning = current_hour < 12
    tomorrow_str = (now_time.date() + timedelta(days=1)).strftime('%Y%m%d')

    def _extract(target_date, start_hour, end_hour):
        pty = str(ncst.get('PTY', '0')) if target_date == today_str else '0'
        sky = '-'
        period_items = [i for i in v_items if i.get('fcstDate') == target_date and start_hour <= int(i.get('fcstTime', '0000')[:2]) <= end_hour]
        for i in period_items:
            if i.get('category') == 'PTY' and str(i.get('fcstValue', '0')) not in ('0', '-'):
                pty = str(i.get('fcstValue'))
                break
        for i in period_items:
            if i.get('category') == 'SKY' and str(i.get('fcstValue', '-')) != '-':
                sky = i.get('fcstValue')
                break
        return sky_pty_to_text(sky, pty)

    if is_morning:
        slot = 'AM'
        labels = ['금일 오전', '금일 오후']
        ov1 = _extract(today_str, 0, 12)
        ov2 = _extract(today_str, 12, 23)
    else:
        slot = 'PM'
        labels = ['금일 오후', '다음날 오전']
        ov1 = _extract(today_str, 12, 23)
        ov2 = _extract(tomorrow_str, 0, 12)

    if ov1 == '-': ov1 = '맑음'
    if ov2 == '-': ov2 = '맑음'

    return {
        'overview_slot': slot, 'overview_labels': labels,
        'overview_1': ov1, 'overview_2': ov2,
        'overview': f"{ov1} / {ov2}"
    }

def generate_forecast_summary(loc_name, data):
    alerts = data.get('alerts', [])
    dust = data.get('dust', {})
    temp = data.get('temperature', {})
    rain_fcst = data.get('rain_forecast', [])
    overview = data.get('overview', '-')

    if alerts:
        named = [a for a in alerts if isinstance(a, dict) and a.get('name')]
        anames = [a['name'] for a in named if not a.get('checked_at')]
        if anames:
            astr = ", ".join(anames[:2])
            if any('PM' in a for a in anames):
                return f"😷 {astr} 발효 중! 마스크를 꼭 착용하세요."
            return f"⚠️ {astr} 발효 중! 안전에 유의하세요."
        if named:
            when = short_time(named[0]['checked_at'], datetime.now(KST).isoformat())
            return f"⚠️ {when}에 {', '.join(a['name'] for a in named[:2])} 발효 중이었어요. 지금은 확인하지 못했습니다."

    if rain_fcst:
        snow_items = [item for item in rain_fcst if item.get('snow', 0) > 0]
        if snow_items:
            tot_snow = sum(item['snow'] for item in snow_items)
            is_over = any('이상' in item.get('snow_text', '') for item in snow_items)
            ftime = snow_items[0].get('time_range', '')
            return f"❄️ {ftime} 눈 예보(예상 적설 {format_snow_text(tot_snow, is_over)})! 빙판길 미끄럼에 주의하세요."
        tot = sum([item.get('amount', 0) for item in rain_fcst])
        ftime = rain_fcst[0].get('time_range', '')
        ptypes = {item.get('ptype', '비') for item in rain_fcst}
        if ptypes == {'눈'}:
            return f"❄️ {ftime} 눈 예보(강수량 {round(tot, 1)}mm)! 빙판길 미끄럼에 주의하세요."
        if ptypes & {'눈', '비/눈'}:
            return f"🌨️ {ftime} 비 또는 눈 예보(강수량 {round(tot, 1)}mm)! 우산을 챙기고 미끄럼에 주의하세요."
        return f"☔ {ftime} 비 예보(예상 {round(tot, 1)}mm)! 우산을 챙기세요."

    pm10_g = dust.get('pm10_grade', '-')
    pm25_g = dust.get('pm25_grade', '-')
    if pm10_g in ['나쁨', '매우나쁨'] or pm25_g in ['나쁨', '매우나쁨']:
        btype = "미세먼지" if pm10_g in ['나쁨', '매우나쁨'] else "초미세먼지"
        return f"😷 {btype} 농도가 높아요! 마스크 착용을 권장합니다."

    cur_t = temp.get('current')
    max_t = temp.get('max')
    min_t = temp.get('min')
    try:
        ct = float(cur_t)
        if ct >= 33: return f"🌡️ 현재 기온 {ct}℃로 무더워요! 수분을 섭취하세요."
        elif ct <= 0: return f"🧊 현재 기온 {ct}℃ 영하권 추위입니다. 따뜻하게 입으세요!"
    except (ValueError, TypeError): pass

    try:
        if float(max_t) - float(min_t) >= 10:
            return f"🧥 일교차가 크니 겉옷을 준비하세요 (최고 {max_t}℃ / 최저 {min_t}℃)."
    except (ValueError, TypeError): pass

    if '맑' in overview: return f"☀️ 구름 없이 맑은 날씨입니다 (최고 {max_t}℃)."
    elif '구름' in overview: return f"⛅ 구름이 많은 날씨입니다 (현재 {cur_t}℃)."
    elif '흐림' in overview: return f"☁️ 대체로 흐린 날씨입니다 (현재 {cur_t}℃)."
    return f"🌤️ 현재 날씨는 {overview}입니다 ({cur_t}℃)."

# ============================================================
# 지역별 수집 및 데이터 결합 (Fallback 강화)
# ============================================================
def process_location(name, cfg, now, today_str, alerts_data, hub_future, dust_future, existing_loc=None, existing_data=None):
    """지역 1곳 수집 → (weather.json 항목, (초단기예보, 7일치 단기예보))"""
    nx, ny = cfg['nx'], cfg['ny']
    existing_base_date = (existing_data or {}).get('base_date')
    tomorrow_str = (now.date() + timedelta(days=1)).strftime('%Y%m%d')

    ncst = fetch_ncst(nx, ny, now)
    u_items = fetch_ultra_fcst(nx, ny, now)
    v_all = fetch_vilage_fcst(nx, ny, now, today_str, max_days=6)   # 주간예보까지 한 번에 받는다
    v_items = [it for it in v_all if it['fcstDate'] <= tomorrow_str]
    air = dust_future.result().get(name) or {
        'pm10': '-', 'pm10_grade': '-', 'pm25': '-', 'pm25_grade': '-',
        'is_fallback': False, 'station_used': cfg['station'], 'primary_station': cfg['station']}
    kma_obs = hub_future.result().get(cfg.get('kma_stn'))

    ov_data = get_period_overviews(now, today_str, ncst, u_items, v_items)

    cur_temp = ncst.get('T1H', '-')
    if kma_obs and kma_obs.get('temp') is not None:
        cur_temp = f"{kma_obs['temp']:.1f}"

    temps = []
    if cur_temp != '-':
        try: temps.append(float(cur_temp))
        except (ValueError, TypeError): pass
    for it in v_items:
        if it.get('fcstDate') == today_str and it.get('category') in ('TMN', 'TMX', 'TMP'):
            try: temps.append(float(it['fcstValue']))
            except (ValueError, TypeError): pass

    min_t = f"{min(temps):.1f}" if temps else '-'
    max_t = f"{max(temps):.1f}" if temps else '-'

    w_spd_raw = kma_obs.get('wind_speed') if (kma_obs and kma_obs.get('wind_speed') is not None) else ncst.get('WSD', '-')
    if kma_obs and kma_obs.get('wind_deg') is not None and kma_obs.get('wind_speed') is not None:
        w_dir = wind_dir_text(kma_obs['wind_deg'])
        w_spd_text = f"{kma_obs['wind_speed']:.1f}m/s"
    else:
        w_dir = wind_dir_text(ncst.get('VEC', '-'))
        try: w_spd_text = f"{float(w_spd_raw):.1f}m/s"
        except (ValueError, TypeError): w_spd_text = '-'

    current_hour = now.hour

    # 1. 시간별 누적 강수량(hourly_rn1) 보존 및 집계
    hourly_rn1 = {}
    if existing_loc and existing_base_date == today_str:
        raw_hrn1 = existing_loc.get('hourly_rn1')
        if isinstance(raw_hrn1, dict):
            hourly_rn1 = dict(raw_hrn1)

    # 시각별 관측 강수형태 — 누적 강수가 비였는지 눈이었는지 구분용 (하루 단위 보존)
    hourly_pty = {}
    if existing_loc and existing_base_date == today_str:
        raw_hpty = existing_loc.get('hourly_pty')
        if isinstance(raw_hpty, dict):
            hourly_pty = dict(raw_hpty)

    curr_rn1 = parse_rain_val(ncst.get('RN1', 0))
    hour_key = now.strftime('%H')
    if curr_rn1 > 0:
        hourly_rn1[hour_key] = max(hourly_rn1.get(hour_key, 0.0), curr_rn1)
    try:
        curr_pty = int(ncst.get('PTY', 0))
    except (ValueError, TypeError):
        curr_pty = 0
    if curr_pty > 0:
        hourly_pty[hour_key] = curr_pty

    for it in u_items:
        if it.get('category') == 'RN1' and it.get('fcstDate') == today_str:
            try:
                fh = int(it.get('fcstTime', '0')[:2])
                if fh <= current_hour:
                    hk = f"{fh:02d}"
                    v = parse_rain_val(it.get('fcstValue'))
                    if v > 0 and hk not in hourly_rn1:
                        hourly_rn1[hk] = v
            except (ValueError, TypeError):
                pass

    if kma_obs and kma_obs.get('rn_day') is not None:
        acc_rain = kma_obs['rn_day']
    else:
        acc_rain = sum(hourly_rn1.values())
        if existing_loc and existing_base_date == today_str:
            try:
                prev_acc = float(existing_loc.get('rain_accumulated', 0.0) or 0.0)
                acc_rain = max(acc_rain, prev_acc)
            except (ValueError, TypeError):
                pass

    # 2. 일일 예상 강수량 (현재 시각 ~ 다음날 9시까지) 집계
    hourly_rain = {}

    # 초단기예보(RN1) 반영
    for it in u_items:
        if it.get('category') == 'RN1':
            fdate = it.get('fcstDate')
            try:
                fh = int(it.get('fcstTime', '0')[:2])
                val = parse_rain_val(it.get('fcstValue'))
                if (fdate == today_str and fh >= current_hour) or (fdate == tomorrow_str and fh <= 9):
                    hourly_rain[(fdate, fh)] = val
            except (ValueError, TypeError):
                pass
    ultra_keys = set(hourly_rain)

    # 단기예보(PCP) 반영 (초단기예보 미작성 시각 보완)
    for it in v_items:
        if it.get('category') == 'PCP':
            fdate = it.get('fcstDate')
            try:
                fh = int(it.get('fcstTime', '0')[:2])
                val = parse_rain_val(it.get('fcstValue'))
                key = (fdate, fh)
                if key not in hourly_rain:
                    if (fdate == today_str and fh >= current_hour) or (fdate == tomorrow_str and fh <= 9):
                        hourly_rain[key] = val
            except (ValueError, TypeError):
                pass

    # 단기예보(SNO) 신적설 반영 — 초단기예보에는 적설 항목이 없어 단기예보만 사용
    hourly_snow = {}
    for it in v_items:
        if it.get('category') == 'SNO':
            fdate = it.get('fcstDate')
            try:
                fh = int(it.get('fcstTime', '0')[:2])
            except (ValueError, TypeError):
                continue
            key = (fdate, fh)
            if key not in hourly_snow:
                if (fdate == today_str and fh >= current_hour) or (fdate == tomorrow_str and fh <= 9):
                    hourly_snow[key] = parse_snow_val(it.get('fcstValue'))

    # 시각별 강수형태(PTY) — 단기예보 위에 초단기예보를 덮어써 최신값 우선
    fcst_pty = {}
    for src in (v_items, u_items):
        for it in src:
            if it.get('category') == 'PTY':
                try:
                    fcst_pty[(it.get('fcstDate'), int(it.get('fcstTime', '0')[:2]))] = int(it.get('fcstValue'))
                except (ValueError, TypeError):
                    pass

    # 실황 PTY가 없던 강수 시각은 예보 PTY로 보완
    for hk in hourly_rn1:
        if hk not in hourly_pty:
            p = fcst_pty.get((today_str, int(hk)), 0)
            if p > 0:
                hourly_pty[hk] = p
    acc_ptys = [hourly_pty[h] for h in hourly_rn1 if h in hourly_pty] or list(hourly_pty.values())
    acc_ptype = classify_precip_type(acc_ptys) if acc_rain > 0 else None

    # 강수 시간대 그룹화 및 텍스트 변환
    rain_slots = []
    for key in sorted(set(hourly_rain) | set(hourly_snow)):
        fdate, fh = key
        amt = hourly_rain.get(key, 0.0)
        snow, snow_over = hourly_snow.get(key, (0.0, False))
        # 초단기예보가 '강수없음'이라고 한 시각은 더 오래된 단기예보 적설보다 우선
        if amt <= 0 and key in ultra_keys:
            continue
        if amt > 0 or snow > 0:
            d = datetime.strptime(fdate, '%Y%m%d').date()
            rain_slots.append({'date': d, 'hour': fh, 'amount': amt, 'fdate': fdate,
                               'snow': snow, 'snow_over': snow_over,
                               'pty': fcst_pty.get(key, 0)})

    rain_forecast = []
    if rain_slots:
        groups = []
        cur_grp = [rain_slots[0]]
        for i in range(1, len(rain_slots)):
            prev = cur_grp[-1]
            curr = rain_slots[i]
            is_consecutive = (curr['date'] == prev['date'] and curr['hour'] == prev['hour'] + 1) or \
                             (curr['date'] == prev['date'] + timedelta(days=1) and prev['hour'] == 23 and curr['hour'] == 0)
            if is_consecutive:
                cur_grp.append(curr)
            else:
                groups.append(cur_grp)
                cur_grp = [curr]
        groups.append(cur_grp)

        for grp in groups:
            st = grp[0]
            ed = grp[-1]
            tot_amt = sum(s['amount'] for s in grp)

            st_date_label = "내일 " if st['fdate'] == tomorrow_str else ""
            ed_date_label = "내일 " if ed['fdate'] == tomorrow_str else ""

            ed_hour = ed['hour'] + 1
            ed_hour_str = "24:00" if ed_hour == 24 else f"{ed_hour:02d}:00"

            if st['fdate'] == ed['fdate']:
                time_range = f"{st_date_label}{st['hour']:02d}:00~{ed_hour_str}"
            else:
                time_range = f"{st_date_label}{st['hour']:02d}:00~{ed_date_label}{ed_hour_str}"

            fcst_item = {
                'time_range': time_range,
                'amount': round(tot_amt, 1),
                'ptype': classify_precip_type([s['pty'] for s in grp], any(s['snow'] > 0 for s in grp)),
            }
            tot_snow = sum(s['snow'] for s in grp)
            if tot_snow > 0:
                fcst_item['snow'] = round(tot_snow, 1)
                fcst_item['snow_text'] = format_snow_text(tot_snow, any(s['snow_over'] for s in grp))
            rain_forecast.append(fcst_item)

    cur_reh = ncst.get('REH', '-')
    feels_like = calc_feels_like(cur_temp, cur_reh, w_spd_raw, now.month)

    loc_res = {
        'overview': ov_data['overview'],
        'overview_1': ov_data['overview_1'],
        'overview_2': ov_data['overview_2'],
        'overview_labels': ov_data['overview_labels'],
        'overview_slot': ov_data['overview_slot'],
        'dust': air,
        'temperature': {'current': cur_temp, 'feels_like': feels_like, 'min': min_t, 'max': max_t},
        'wind': {'direction': w_dir, 'speed': w_spd_text},
        # 관측소 실측값이 없어 격자값(초단기실황)으로 대신한 경우 그 기준 시(예: '07'), 실측값이면 None
        'grid_obs_hour': get_ncst_base(now)[1][:2] if (kma_obs or {}).get('temp') is None else None,
        'rain_accumulated': round(acc_rain, 1),
        'rain_accumulated_type': acc_ptype,
        'rain_forecast': rain_forecast,
        'alerts': alerts_data.get(name, []),
        'hourly_rn1': hourly_rn1,
        'hourly_pty': hourly_pty,
    }

    # ★ Fallback 검증: 만약 새 데이터의 기온/개황이 '-' 인 경우 기존 유효 데이터 유지
    if existing_loc and isinstance(existing_loc, dict):
        if loc_res['overview'] == '-' and existing_loc.get('overview') not in ('-', None):
            loc_res['overview'] = existing_loc['overview']
            loc_res['overview_1'] = existing_loc.get('overview_1', '-')
            loc_res['overview_2'] = existing_loc.get('overview_2', '-')
        if loc_res['temperature']['current'] == '-' and existing_loc.get('temperature', {}).get('current') not in ('-', None):
            loc_res['temperature'] = existing_loc['temperature']
            loc_res['grid_obs_hour'] = existing_loc.get('grid_obs_hour')
        if loc_res['dust']['pm10'] == '-' and existing_loc.get('dust', {}).get('pm10') not in ('-', None):
            # 언제 받은 값인지 화면에 표시하도록 처음 받은 시각을 함께 남긴다
            old = existing_loc['dust']
            loc_res['dust'] = {**old, 'received_at': old.get('received_at') or (existing_data or {}).get('updated_at')}
        # 단기예보를 못 받으면 개황이 '맑음', 예상 강수가 '없음'으로 잘못 표시되므로 오늘 받아둔 예보를 유지
        if not v_items and existing_base_date == today_str:
            for k in ('overview', 'overview_1', 'overview_2', 'overview_labels', 'overview_slot', 'rain_forecast'):
                if k in existing_loc:
                    loc_res[k] = existing_loc[k]
            for k in ('min', 'max'):
                loc_res['temperature'][k] = existing_loc.get('temperature', {}).get(k, '-')

    loc_res['forecast_summary'] = generate_forecast_summary(name, loc_res)
    return loc_res, (u_items, v_all)

def get_mid_tmfc_candidates(now):
    """중기예보 발표시각(06시/18시) 후보 — 최신순 2개"""
    d = now.date()
    y = d - timedelta(days=1)
    if now.hour >= 18:
        return [(d, '1800'), (d, '0600')]
    if now.hour >= 6:
        return [(d, '0600'), (y, '1800')]
    return [(y, '1800'), (y, '0600')]

def fetch_mid_fcst(op, reg_id, now):
    """중기예보 조회 → (발표일 date, item dict). 최신 발표분이 아직 없으면 직전 발표분 사용"""
    for tm_date, hhmm in get_mid_tmfc_candidates(now):
        data = safe_api_get(f"{BASE_MID}/{op}", {
            'pageNo': '1', 'numOfRows': '10', 'dataType': 'JSON',
            'regId': reg_id, 'tmFc': tm_date.strftime('%Y%m%d') + hhmm
        }, service_name=f'기상청 중기예보({op})')
        try:
            item = data['response']['body']['items']['item'][0]
            if item:
                return tm_date, item
        except (KeyError, TypeError, IndexError):
            continue
    return None, {}

def _most_common(values):
    """최빈값 (동률이면 큰 값 = 더 흐린/궂은 쪽)"""
    counts = {}
    for v in values:
        counts[v] = counts.get(v, 0) + 1
    return max(counts, key=lambda v: (counts[v], v))

def _short_term_day(d_items):
    """단기예보 하루치 → {'min','max','complete','overview','wind_dir','wind_spd'}"""
    def _vals(cat):
        out = []
        for it in d_items:
            if it.get('category') == cat:
                try: out.append(float(it['fcstValue']))
                except (KeyError, ValueError, TypeError): pass
        return out

    res = {}
    tmp, tmn, tmx = _vals('TMP'), _vals('TMN'), _vals('TMX')
    if tmp or tmn or tmx:
        res['min'] = min(tmn + tmp)  if (tmn or tmp) else None
        res['max'] = max(tmx + tmp)  if (tmx or tmp) else None
        hours = {it.get('fcstTime', '')[:2] for it in d_items if it.get('category') == 'TMP'}
        res['complete'] = bool(tmn and tmx) or len(hours) >= 20

    # 개황: 낮(06~20시) 기준. 강수가 있으면 강수형태, 없으면 하늘상태 최빈값
    day_items = [it for it in d_items if 6 <= int(it.get('fcstTime', '0000')[:2]) <= 20] or d_items
    ptys, skys = [], []
    for it in day_items:
        try:
            v = int(it.get('fcstValue'))
        except (ValueError, TypeError):
            continue
        if it.get('category') == 'PTY' and v > 0:
            ptys.append(v)
        elif it.get('category') == 'SKY':
            skys.append(v)
    # D+3 이후는 3시간 간격이라 낮 시간 표본이 5개 남짓 → 4개 이상이면 하루 대표값으로 인정
    if len(skys) >= 4:
        sky = _most_common(skys)
        if ptys:
            # 중기예보 표기와 맞춤: '흐리고 비', '구름많고 눈', (맑음 + 강수) → '비'
            prefix = {3: '구름많고 ', 4: '흐리고 '}.get(sky, '')
            res['overview'] = prefix + {1: '비', 2: '비/눈', 3: '눈', 4: '소나기'}.get(_most_common(ptys), '비')
        else:
            res['overview'] = sky_pty_to_text(sky, 0)

    # 바람: 풍속 평균, 풍향은 풍속 가중 벡터 평균
    wind = {}
    for it in d_items:
        if it.get('category') in ('VEC', 'WSD'):
            try:
                wind.setdefault((it.get('fcstTime'), it.get('category')), float(it['fcstValue']))
            except (KeyError, ValueError, TypeError):
                pass
    pairs = [(wind[(t, 'VEC')], wind[(t, 'WSD')]) for (t, c) in wind if c == 'VEC' and (t, 'WSD') in wind]
    if len(pairs) >= 4:
        u = sum(s * math.sin(math.radians(d)) for d, s in pairs)
        v = sum(s * math.cos(math.radians(d)) for d, s in pairs)
        res['wind_spd'] = sum(s for _, s in pairs) / len(pairs)
        res['wind_dir'] = wind_dir_text(math.degrees(math.atan2(u, v)) % 360)
    return res

def _mid_term_day(target_date, ta_base, ta, land_base, land):
    """중기예보 하루치 → {'min','max','overview'} (발표일 기준 n일 후 키 사용)"""
    res = {}
    if ta_base:
        n = (target_date - ta_base).days
        if ta.get(f'taMin{n}') is not None and ta.get(f'taMax{n}') is not None:
            res['min'], res['max'] = float(ta[f'taMin{n}']), float(ta[f'taMax{n}'])
    if land_base:
        n = (target_date - land_base).days
        am, pm = land.get(f'wf{n}Am'), land.get(f'wf{n}Pm')
        if am and pm:
            res['overview'] = am if am == pm else f"{am}/{pm}"
        elif land.get(f'wf{n}'):
            res['overview'] = land[f'wf{n}']
    return res

def build_weekly(now, v_items, mid_ta, mid_land, previous):
    """7일 예보: 단기예보(약 4일) + 중기예보(그 이후). 못 받은 칸은 이전 예보의 같은 날짜 값, 그것도 없으면 '-'"""
    ta_base, ta = mid_ta
    land_base, land = mid_land
    weekday_kr = ['월', '화', '수', '목', '금', '토', '일']
    prev_days = {d.get('date'): d for d in previous}
    weekly = []

    for i in range(7):
        target_date = now.date() + timedelta(days=i)
        dt_str = target_date.strftime('%Y%m%d')
        prev = prev_days.get(target_date.isoformat(), {})

        s = _short_term_day([it for it in v_items if it.get('fcstDate') == dt_str])
        m = _mid_term_day(target_date, ta_base, ta, land_base, land)

        # 기온: 하루가 온전한 단기예보 > 중기예보 > 일부 시간뿐인 단기예보
        if s.get('complete') or ('min' not in m and s.get('min') is not None):
            min_v, max_v = s.get('min'), s.get('max')
        else:
            min_v, max_v = m.get('min'), m.get('max')
        prev_temp = prev.get('temperature', {})

        weekly.append({
            'date': target_date.isoformat(),
            'date_display': f"{target_date.strftime('%m.%d')} ({weekday_kr[target_date.weekday()]})",
            'overview': s.get('overview') or m.get('overview') or prev.get('overview', '-'),
            'temperature': {
                'min': f"{min_v:.1f}" if min_v is not None else prev_temp.get('min', '-'),
                'max': f"{max_v:.1f}" if max_v is not None else prev_temp.get('max', '-'),
            },
            'wind': {
                'direction': s.get('wind_dir', '-'),
                'speed': f"{s['wind_spd']:.1f}m/s" if 'wind_spd' in s else '-',
            },
        })
    return weekly

def build_hourly(now, u_items, v_items):
    """다음 시각부터 HOURLY_HOURS 시간의 기온·하늘상태·강수확률. 초단기예보(약 6시간)가 있으면 그 값이 우선"""
    def _by_hour(items):
        out = {}
        for it in items:
            out.setdefault((it.get('fcstDate'), it.get('fcstTime', '')[:2]), {}).setdefault(it.get('category'), it.get('fcstValue'))
        return out
    def _num(v):
        try:
            f = float(v)
        except (ValueError, TypeError):
            return None
        return int(round(f)) if abs(f) < 900 else None     # ±900 이상은 결측

    ultra, vilage = _by_hour(u_items), _by_hour(v_items)
    hourly = []
    for i in range(1, HOURLY_HOURS + 1):
        t = now.replace(minute=0, second=0, microsecond=0) + timedelta(hours=i)
        key = (t.strftime('%Y%m%d'), t.strftime('%H'))
        u, v = ultra.get(key, {}), vilage.get(key, {})
        temp = _num(u.get('T1H'))
        if temp is None:
            temp = _num(v.get('TMP'))
        if temp is None:
            continue
        pop = _num(v.get('POP'))
        # 강수확률은 단기예보에만 있다. 더 최신인 초단기예보와 비·눈 여부가 다르면 맞지 않는 확률이므로 비운다
        if 'PTY' in u and bool(_num(u['PTY'])) != bool(_num(v.get('PTY'))):
            pop = None
        hourly.append({
            'time': t.strftime('%Y-%m-%dT%H'),
            'temp': temp,
            'overview': sky_pty_to_text(u.get('SKY', v.get('SKY')), u.get('PTY', v.get('PTY'))),
            'pop': pop,
        })
    return hourly

def build_detail(now, forecasts, existing):
    """지역별 시간대별·주간 예보 (weather_detail.json). 단기예보를 못 받은 지역은 기존 예보를 유지한다.
    forecasts: {지역명: (초단기예보, 7일치 단기예보)}"""
    previous = existing.get('locations') or {}
    names = [n for n in LOCATION_ORDER if forecasts.get(n, ([], []))[1]]
    with ThreadPoolExecutor(max_workers=len(LOCATION_ORDER)) as ex:
        mid_ta = {n: ex.submit(fetch_mid_fcst, 'getMidTa', MID_REGIONS[n][0], now) for n in names}
        mid_land = {reg: ex.submit(fetch_mid_fcst, 'getMidLandFcst', reg, now) for reg in {MID_REGIONS[n][1] for n in names}}

    locations = {n: previous[n] for n in LOCATION_ORDER if n in previous}
    for n in names:
        u_items, v_items = forecasts[n]
        locations[n] = {
            'hourly': build_hourly(now, u_items, v_items),
            'weekly': build_weekly(now, v_items, mid_ta[n].result(), mid_land[MID_REGIONS[n][1]].result(),
                                   previous.get(n, {}).get('weekly', [])),
        }
    no_mid = [n for n in names if not (mid_ta[n].result()[0] and mid_land[MID_REGIONS[n][1]].result()[0])]
    print(f"  [상세예보] {len(names)}/{len(LOCATION_ORDER)}개 지역 갱신 (중기예보 못 받음: {', '.join(no_mid) or '없음'})")
    return {'updated_at': now.strftime('%Y-%m-%dT%H:%M:%S+09:00'), 'locations': locations}

# ============================================================
# 메인 실행
# ============================================================
def main():
    global _deadline
    started = time.monotonic()
    _deadline = started + TIME_BUDGET
    now = datetime.now(KST)
    today_str = now.strftime('%Y%m%d')

    print(f"=== [고속 병렬 수집] 날씨 데이터 수집 시작 ===")
    print(f"시각: {now.strftime('%Y-%m-%d %H:%M:%S KST')}")

    out_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'data')
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, 'weather.json')

    # 기존 weather.json 읽기 (장애 발생 시 100% 보존용)
    existing_data = None
    if os.path.exists(out_path):
        try:
            with open(out_path, 'r', encoding='utf-8') as f:
                existing_data = json.load(f)
        except Exception:
            existing_data = None

    # 관측소 실측값과 미세먼지는 재시도 시간을 벌 수 있도록 가장 먼저, 다른 수집과 나란히 받는다
    early_exec = ThreadPoolExecutor(max_workers=2)
    hub_future = early_exec.submit(fetch_hub_observations, [cfg['kma_stn'] for cfg in LOCATIONS.values()])
    dust_future = early_exec.submit(fetch_dust_observations)
    early_exec.shutdown(wait=False)

    # 특보 및 미세먼지 경보 병렬 수집
    with ThreadPoolExecutor(max_workers=2) as alert_exec:
        f_alerts = alert_exec.submit(fetch_alerts)
        f_dust = alert_exec.submit(fetch_dust_alerts)
        fetched_alerts = {'weather': f_alerts.result(), 'dust': f_dust.result()}
    updated_at_str = now.strftime('%Y-%m-%dT%H:%M:%S+09:00')
    combined_alerts, alert_check = combine_alerts(fetched_alerts, existing_data, updated_at_str)

    # 8개 지역 초고속 병렬 수집 (Concurrent Execution)
    locations_data = {}
    forecasts = {}
    def _fetch_single_location(name):
        cfg = LOCATIONS[name]
        existing_loc = existing_data.get('locations', {}).get(name) if existing_data else None
        try:
            res, forecasts[name] = process_location(name, cfg, now, today_str, combined_alerts, hub_future, dust_future, existing_loc, existing_data)
            return name, res
        except Exception as e:
            print(f"  [{name}] 수집 오류: {e}")
            if existing_loc:
                return name, {**existing_loc, 'alerts': combined_alerts[name]}
            return name, {
                'overview': '-', 'dust': {'pm10': '-', 'pm10_grade': '-', 'pm25': '-', 'pm25_grade': '-'},
                'temperature': {'current': '-', 'feels_like': '-', 'min': '-', 'max': '-'},
                'wind': {'direction': '-', 'speed': '-'}, 'rain_accumulated': 0, 'rain_forecast': [],
                'alerts': [], 'forecast_summary': f"🌤️ {name} 기상 정보 수집 중입니다."
            }

    print("  [병렬 수집] 8개 지역 동시 수집 중...")
    with ThreadPoolExecutor(max_workers=len(LOCATION_ORDER)) as loc_exec:
        futures = {loc_exec.submit(_fetch_single_location, name): name for name in LOCATION_ORDER}
        for future in as_completed(futures):
            loc_name, loc_res = future.result()
            locations_data[loc_name] = loc_res

    # LOCATION_ORDER 순서 정렬
    locations_data = {name: locations_data[name] for name in LOCATION_ORDER if name in locations_data}

    # API 상태 판별
    kma_stat = SERVICE_STATS.get('기상청 초단기실황', {'ok': 0, 'fail': 0})
    failed_svcs = [k for k, v in SERVICE_STATS.items() if v['fail'] > 0 and v['ok'] == 0]

    if kma_stat['ok'] == 0 and kma_stat['fail'] > 0:
        api_code = "ERROR"
        api_msg = "공공데이터포털(기상청 API) 응답 지연으로 기존 관측 데이터를 유효 유지합니다."
    elif failed_svcs:
        api_code = "WARNING"
        api_msg = f"공공데이터포털 일부 서비스({', '.join(failed_svcs)}) 응답 지연이 발생하였습니다."
    else:
        api_code = "OK"
        api_msg = "공공데이터포털 API 수집 정상 완료"

    base_date = today_str
    date_disp = now.strftime('%m.%d')
    day_week = ['월', '화', '수', '목', '금', '토', '일'][now.weekday()]
    time_disp = now.strftime('%H:%M')

    if api_code == "ERROR" and existing_data:
        base_date = existing_data.get('base_date', base_date)
        date_disp = existing_data.get('date_display', date_disp)
        day_week = existing_data.get('day_of_week', day_week)
        time_disp = existing_data.get('time_display', time_disp)
        updated_at_str = existing_data.get('updated_at', updated_at_str)
        locations_data = existing_data.get('locations') or locations_data
        alert_check = existing_data.get('alert_check') or alert_check

    result = {
        'updated_at': updated_at_str,
        'base_date': base_date,
        'date_display': date_disp,
        'day_of_week': day_week,
        'time_display': time_disp,
        'api_status': {
            'code': api_code,
            'message': api_msg,
            'failed_services': failed_svcs,
            'degraded_services': []
        },
        'alert_check': alert_check,
        'locations': locations_data,
        'location_order': LOCATION_ORDER,
    }

    with open(out_path, 'w', encoding='utf-8') as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(f"[SUCCESS] weather.json 저장 완료 ({os.path.getsize(out_path)} bytes)")

    # 시간대별·주간 예보 저장
    try:
        detail_path = os.path.join(out_dir, 'weather_detail.json')
        existing_detail = {}
        if os.path.exists(detail_path):
            with open(detail_path, 'r', encoding='utf-8') as f:
                existing_detail = json.load(f)
        detail = build_detail(now, forecasts, existing_detail)
        with open(detail_path, 'w', encoding='utf-8') as f:
            json.dump(detail, f, ensure_ascii=False, separators=(',', ':'))
        print(f"[SUCCESS] weather_detail.json 저장 완료 ({os.path.getsize(detail_path)} bytes)")
    except Exception as e:
        print(f"[WARNING] 시간대별·주간 예보 저장 실패: {e}")

    # API 실시간 진단 실행 및 결과 저장
    try:
        sys.path.append(os.path.dirname(os.path.abspath(__file__)))
        from diag_all_api import run_and_save_diag
        run_and_save_diag(out_dir)
        print(f"[SUCCESS] api_diag_result.json 실시간 진단 완료")
    except Exception as e:
        print(f"[WARNING] API 진단 저장 실패: {e}")

    print(f"=== 수집 프로세스 종료 (상태: {api_code}, 소요 {time.monotonic() - started:.0f}초) ===")

if __name__ == '__main__':
    main()
