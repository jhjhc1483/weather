/**
 * 기상예보 대시보드 — 프론트엔드 스크립트 (완료 알림 및 스마트 폴링 지원)
 *
 * - data/weather.json fetch 및 동적 표출
 * - 다크 / 라이트 모드 전환 (localStorage)
 * - 갱신 버튼 클릭 시 백그라운드 트리거 및 갱신 완료 자동 감지 & 토스트 알림
 * - [업데이트] Vercel(.py) 및 Cloudflare(JS) 서버리스 환경 완벽 호환 지원
 */

(function () {
  'use strict';

  /* ======== 도메인 환경 감지 (Vercel / Cloudflare 호환) ======== */
  const isVercel = window.location.hostname.includes('vercel.app');

  /* ======== 상수 ======== */
  const DATA_URL = 'data/weather.json';
  
  // 접속 환경에 따라 백엔드 API 호출 주소를 동적으로 결정합니다.
  const TRIGGER_URL = isVercel ? '/api/trigger.py' : '/api/trigger';
  const CHECK_URL = isVercel ? '/api/check.py' : '/api/check';
  
  const DETAIL_URL = '/data/weather_detail.json'; // 시간대별·주간 예보
  const AUTO_RELOAD_MS = 5 * 60 * 1000;  // 5분 자동 백그라운드 재로드
  const POLL_INTERVAL_MS = 20000;        // 갱신 요청 후 20초 간격 감지
  const POLL_TIMEOUT_MS = 3 * 60 * 1000; // 갱신 요청 후 3분 안에 수집이 안 끝나면 실패로 안내

  const LOCATION_ORDER = ['양평', '경산', '사천', '함안', '성주', '세종', '계룡', '임실'];
  const STORAGE_MOBILE_LOC = 'weather_mobile_selected_loc';
  const STORAGE_VIEW_MODE = 'weather_view_mode';

  /* ======== DOM ======== */
  const $body = document.getElementById('weather-body');
  const $tfoot = document.getElementById('weather-tfoot');
  const $mainTitle = document.getElementById('main-title');
  const $time = document.getElementById('time-display');
  const $apiBadge = document.getElementById('api-status-badge');
  const $obsNotes = [document.getElementById('obs-note'), document.getElementById('m-obs-note')].filter(Boolean);
  const $btn = document.getElementById('refresh-btn');
  const $btnText = $btn ? $btn.querySelector('.btn-text') : null;
  const $toast = document.getElementById('toast');
  const $themeBtn = document.getElementById('theme-toggle-btn');

  /* ======== 모바일 전용 DOM ======== */
  const $mMainTitle = document.getElementById('m-main-title');
  const $mTime = document.getElementById('m-time-display');
  const $mRefreshStatus = document.getElementById('m-refresh-status');
  const $mApiBadge = document.getElementById('m-api-status-badge');
  const $mRefreshBtn = document.getElementById('m-refresh-btn');
  const $mDiagBtn = document.getElementById('m-diag-btn');
  const $mThemeBtn = document.getElementById('m-theme-toggle-btn');
  const $mLocChips = document.getElementById('m-loc-chips');
  const $mMainContent = document.getElementById('m-main-content');
  const $mReadmeBtn = document.getElementById('m-readme-btn');
  const $switchPcViewBtn = document.getElementById('switch-pc-view-btn');
  const $returnMobileViewBtn = document.getElementById('return-mobile-view-btn');

  /* ======== 상태 변수 ======== */
  const COOL_DOWN_MS = 30 * 60 * 1000; // 30분 쿨다운
  const STALE_HOURS = 3;               // 갱신한 지 이 시간이 지나면 기준 시각을 주황색으로 표시
  let latestWeatherData = null;
  let detailData = null;
  let selectedMobileLoc = '';
  let currentUpdatedAt = '';
  let lastUpdatedAtTimestamp = 0;
  let currentApiStatus = null;
  let pollingStartUpdatedAt = '';
  let isPolling = false;
  let isDeployWaiting = false; // 수집 완료 후 호스팅 서버 최신 데이터 반영 대기 중 여부
  let pollIntervalId = null;
  let deployCheckIntervalId = null;
  let pollTimeoutId = null;
  let audioCtx = null;

  /* ======== 버튼 쿨타임 및 진행 상태 관리 ======== */
  function updateButtonState() {
    if (!$btn) return;

    // 1. Action 실행 중 또는 배포 반영 중 (스마트 폴링 중)
    if (isPolling) {
      $btn.disabled = true;
      $btn.classList.add('loading');
      $btn.classList.remove('cooldown');
      if ($btnText) {
        $btnText.textContent = isDeployWaiting ? '반영 중...' : '갱신 중...';
      }
      $btn.setAttribute('title', isDeployWaiting 
        ? '수집이 완료되었습니다. 최신 데이터 반영 중입니다 (약 10~20초 소요)' 
        : 'GitHub Actions 갱신 진행 중입니다 (약 1~3분 소요)');
      if ($mRefreshBtn) {
        $mRefreshBtn.disabled = true;
        $mRefreshBtn.classList.add('loading');
        $mRefreshBtn.classList.remove('cooldown');
      }
      if ($mRefreshStatus) {
        $mRefreshStatus.style.display = 'inline';
        $mRefreshStatus.className = 'm-refresh-status polling';
        $mRefreshStatus.textContent = isDeployWaiting ? '반영 중...' : '갱신 중...';
      }
      return;
    }

    // 2. 갱신 후 30분 쿨타임 검사
    const now = Date.now();
    let elapsed = 0;
    if (lastUpdatedAtTimestamp > 0) {
      elapsed = now - lastUpdatedAtTimestamp;
    }

    if (lastUpdatedAtTimestamp > 0 && elapsed < COOL_DOWN_MS) {
      const remainingMs = COOL_DOWN_MS - elapsed;
      const remainingMin = Math.max(1, Math.ceil(remainingMs / (60 * 1000)));

      // 쿨타임 종료 예상 시각
      const targetDate = new Date(lastUpdatedAtTimestamp + COOL_DOWN_MS);
      const hours = String(targetDate.getHours()).padStart(2, '0');
      const mins = String(targetDate.getMinutes()).padStart(2, '0');

      $btn.disabled = true;
      $btn.classList.remove('loading');
      $btn.classList.add('cooldown');
      if ($btnText) $btnText.textContent = `${remainingMin}분 후 가능`;
      $btn.setAttribute('title', `최신 데이터 유지 중 (30분 쿨타임). ${hours}:${mins} 이후 갱신 가능`);
      if ($mRefreshBtn) {
        $mRefreshBtn.disabled = true;
        $mRefreshBtn.classList.remove('loading');
        $mRefreshBtn.classList.add('cooldown');
        $mRefreshBtn.setAttribute('title', `${hours}:${mins} 이후 갱신 가능`);
      }
      if ($mRefreshStatus) {
        $mRefreshStatus.style.display = 'inline';
        $mRefreshStatus.className = 'm-refresh-status';
        $mRefreshStatus.textContent = `${remainingMin}분 후 갱신`;
      }
    } else {
      // 3. 정상 상태 (갱신 가능)
      $btn.disabled = false;
      $btn.classList.remove('loading', 'cooldown');
      if ($btnText) $btnText.textContent = '지금 갱신';
      $btn.setAttribute('title', '지금 데이터 갱신 요청 (약 1~3분 소요)');
      if ($mRefreshBtn) {
        $mRefreshBtn.disabled = false;
        $mRefreshBtn.classList.remove('loading', 'cooldown');
        $mRefreshBtn.setAttribute('title', '지금 데이터 갱신 요청 (약 1~3분 소요)');
      }
      if ($mRefreshStatus) {
        $mRefreshStatus.style.display = 'none';
      }
    }
  }

  /* ======== 테마 관리 ======== */
  function initTheme() {
    const savedTheme = localStorage.getItem('theme') || 'light';
    setTheme(savedTheme);
  }

  function setTheme(theme) {
    if (theme === 'light') {
      document.documentElement.setAttribute('data-theme', 'light');
      if ($themeBtn) $themeBtn.setAttribute('title', '다크 모드로 전환');
      if ($mThemeBtn) $mThemeBtn.setAttribute('title', '다크 모드로 전환');
    } else {
      document.documentElement.removeAttribute('data-theme');
      if ($themeBtn) $themeBtn.setAttribute('title', '라이트 모드로 전환');
      if ($mThemeBtn) $mThemeBtn.setAttribute('title', '라이트 모드로 전환');
    }
    localStorage.setItem('theme', theme);
  }

  function toggleTheme() {
    const currentTheme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    setTheme(currentTheme === 'light' ? 'dark' : 'light');
  }

  if ($themeBtn) $themeBtn.addEventListener('click', toggleTheme);
  if ($mThemeBtn) $mThemeBtn.addEventListener('click', toggleTheme);

  /* ======== 모바일 / PC 보기 모드 전환 (모바일 화면 전용) ======== */
  function initViewMode() {
    try {
      const savedMode = localStorage.getItem(STORAGE_VIEW_MODE);
      if (savedMode === 'pc') {
        document.documentElement.classList.add('force-pc-view');
      } else {
        document.documentElement.classList.remove('force-pc-view');
      }
    } catch (e) {}
  }

  function setViewMode(mode) {
    if (mode === 'pc') {
      document.documentElement.classList.add('force-pc-view');
      try { localStorage.setItem(STORAGE_VIEW_MODE, 'pc'); } catch (e) {}
      window.scrollTo({ top: 0, behavior: 'auto' });
    } else {
      document.documentElement.classList.remove('force-pc-view');
      try { localStorage.setItem(STORAGE_VIEW_MODE, 'mobile'); } catch (e) {}
      window.scrollTo({ top: 0, behavior: 'auto' });
      scrollActiveChipIntoView('auto');
    }
  }

  if ($switchPcViewBtn) {
    $switchPcViewBtn.addEventListener('click', function () {
      setViewMode('pc');
    });
  }
  if ($returnMobileViewBtn) {
    $returnMobileViewBtn.addEventListener('click', function () {
      setViewMode('mobile');
    });
  }

  /* ======== 유틸 ======== */
  function dustBadgeClass(grade) {
    const map = { '좋음': 'dust-good', '보통': 'dust-normal', '나쁨': 'dust-bad', '매우나쁨': 'dust-very-bad' };
    return map[grade] || '';
  }

  function alertTagClass(text) {
    return text.includes('경보') ? 'alert-danger' : 'alert-warn';
  }

  function escHtml(str) {
    const d = document.createElement('div');
    d.textContent = str;
    return d.innerHTML;
  }

  /* ======== 풍향 → 화살표 매핑 ======== */
  const WIND_ARROW_MAP = {
    '북풍': 180, '북북동풍': 202.5, '북동풍': 225, '동북동풍': 247.5,
    '동풍': 270, '동남동풍': 292.5, '남동풍': 315, '남남동풍': 337.5,
    '남풍': 0, '남남서풍': 22.5, '남서풍': 45, '서남서풍': 67.5,
    '서풍': 90, '서북서풍': 112.5, '북서풍': 135, '북북서풍': 157.5,
  };

  /* ======== 기상특보 발표 기준 데이터 ======== */
  const ALERT_CRITERIA = {
    '폭염': {
      '주의보': '일 최고체감온도 33℃ 이상이 2일 이상 지속될 것으로 예상될 때',
      '경보': '일 최고체감온도 35℃ 이상이 2일 이상 지속될 것으로 예상될 때'
    },
    '한파': {
      '주의보': '아침 최저기온이 전날보다 10℃ 이상 하강하여 3℃ 이하이고 평년값보다 3℃ 이상 낮을 것으로 예상될 때, 또는 아침 최저기온이 −12℃ 이하가 2일 이상 지속될 것으로 예상될 때',
      '경보': '아침 최저기온이 전날보다 15℃ 이상 하강하여 3℃ 이하이고 평년값보다 3℃ 이상 낮을 것으로 예상될 때, 또는 아침 최저기온이 −15℃ 이하가 2일 이상 지속될 것으로 예상될 때'
    },
    '호우': {
      '주의보': '3시간 강우량이 60mm 이상 또는 12시간 강우량이 110mm 이상 예상될 때',
      '경보': '3시간 강우량이 90mm 이상 또는 12시간 강우량이 180mm 이상 예상될 때'
    },
    '대설': {
      '주의보': '24시간 신적설이 5cm 이상 예상될 때',
      '경보': '24시간 신적설이 20cm 이상 예상될 때 (산지는 30cm 이상)'
    },
    '강풍': {
      '주의보': '육상에서 풍속 14m/s 이상 또는 순간풍속 20m/s 이상 예상될 때',
      '경보': '육상에서 풍속 21m/s 이상 또는 순간풍속 26m/s 이상 예상될 때'
    },
    '건조': {
      '주의보': '실효습도 35% 이하가 2일 이상 지속될 것으로 예상될 때',
      '경보': '실효습도 25% 이하가 2일 이상 지속될 것으로 예상될 때'
    },
    '태풍': {
      '주의보': '태풍으로 인하여 강풍, 풍랑, 호우, 폭풍해일 현상 등이 주의보 기준에 도달할 것으로 예상될 때',
      '경보': '태풍으로 인하여 강풍(풍속 21m/s 이상), 풍랑(파고 5m 이상), 호우(12시간 180mm 이상), 폭풍해일 현상 중 하나가 발생할 것으로 예상될 때'
    },
    '황사': {
      '주의보': '황사로 인해 1시간 평균 미세먼지(PM10) 농도가 300㎍/㎥ 이상이 2시간 이상 지속될 것으로 예상될 때',
      '경보': '황사로 인해 1시간 평균 미세먼지(PM10) 농도가 800㎍/㎥ 이상이 2시간 이상 지속될 것으로 예상될 때'
    },
    '풍랑': {
      '주의보': '해상에서 풍속 14m/s 이상이 3시간 이상 지속되거나 유의파고가 3m 이상 예상될 때',
      '경보': '해상에서 풍속 21m/s 이상이 3시간 이상 지속되거나 유의파고가 5m 이상 예상될 때'
    },
    '열대야': {
      '참고': '밤사이(18:01 ~ 다음날 09:00) 최저기온이 25℃ 이상 유지되는 현상'
    },
    '폭풍해일': {
      '주의보': '지진해일, 천조조 및 기풍 등의 영향으로 해수면이 상승하여 주의보 기준 해일고에 도달할 것으로 예상될 때',
      '경보': '지진해일, 천조조 및 기풍 등의 영향으로 해수면이 상승하여 경보 기준 해일고에 도달할 것으로 예상될 때'
    },
    '안개': {
      '주의보': '시정이 1km 미만으로 제한되어 교통 등 야외 활동에 주의가 필요할 때'
    },
    'PM10': {
      '주의보': '기상조건 등을 고려하여 PM10 1시간 평균농도가 150㎍/㎥ 이상 2시간 이상 지속될 때',
      '경보': '기상조건 등을 고려하여 PM10 1시간 평균농도가 300㎍/㎥ 이상 2시간 이상 지속될 때'
    },
    'PM2.5': {
      '주의보': '기상조건 등을 고려하여 PM2.5 1시간 평균농도가 75㎍/㎥ 이상 2시간 이상 지속될 때',
      '경보': '기상조건 등을 고려하여 PM2.5 1시간 평균농도가 150㎍/㎥ 이상 2시간 이상 지속될 때'
    }
  };

  /* ======== 데이터 표출 렌더러 ======== */
  function getWeatherEmoji(overview) {
    if (!overview || overview === '-') return '';
    if (overview.includes('맑')) return '☀️';
    if (overview.includes('구름')) return '⛅';
    if (overview.includes('비') || overview.includes('빗') || overview.includes('소나기')) return '☔';
    if (overview.includes('눈')) return '❄️';
    if (overview.includes('흐림') || overview.includes('흐리고')) return '☁️';
    return '🌤️';
  }

  function renderOverview1(loc) {
    const text = loc.overview_1 || loc.overview || '-';
    if (text === '-') return '-';
    const emoji = getWeatherEmoji(text);
    return `<span class="overview-cell"><span class="weather-icon-emoji">${emoji}</span> <span class="overview-text">${escHtml(text)}</span></span>`;
  }

  function renderOverview2(loc) {
    const text = loc.overview_2 || loc.overview || '-';
    if (text === '-') return '-';
    const emoji = getWeatherEmoji(text);
    return `<span class="overview-cell"><span class="weather-icon-emoji">${emoji}</span> <span class="overview-text">${escHtml(text)}</span></span>`;
  }

  // 이번에 새로 받지 못해 이전 값을 그대로 보여주는 경우 그 시각 ('06:03', 기준일과 다른 날이면 '01.01 06:03')
  function formatKeptTime(iso) {
    if (!iso) return '';
    const baseDate = String((latestWeatherData && latestWeatherData.updated_at) || '').slice(0, 10);
    const day = iso.slice(0, 10) === baseDate ? '' : iso.slice(5, 10).replace('-', '.') + ' ';
    return day + iso.slice(11, 16);
  }

  function renderDustPM10(loc) {
    const g = loc.dust.pm10_grade;
    const val = loc.dust.pm10;
    if (val === '-') {
      const info = loc.dust && loc.dust.primary_station
        ? `에어코리아 측정소(${loc.dust.primary_station} 및 인근 백업) 점검·교정 중`
        : '에어코리아 측정소 점검·교정 중 (수집 일시 중단)';
      return `<span class="dust-na-badge" data-tooltip="${escHtml(info)}">-</span>`;
    }
    const cls = dustBadgeClass(g);
    const text = (g && g !== '-') ? `${escHtml(g)} (${val})` : `${val} ㎍/㎥`;
    let html = `<span class="dust-badge ${cls}">${text}</span>`;
    if (loc.dust && loc.dust.is_fallback) {
      const info = `1차 관측소(${loc.dust.primary_station}) 점검으로 인근 관측소(${loc.dust.station_used})에서 수집`;
      html += ` <span class="fallback-badge" title="${escHtml(info)}" data-tooltip="${escHtml(info)}">!</span>`;
    }
    return html;
  }

  function renderDustPM25(loc) {
    const g = loc.dust.pm25_grade;
    const val = loc.dust.pm25;
    if (val === '-') {
      const info = loc.dust && loc.dust.primary_station
        ? `에어코리아 측정소(${loc.dust.primary_station} 및 인근 백업) 점검·교정 중`
        : '에어코리아 측정소 점검·교정 중 (수집 일시 중단)';
      return `<span class="dust-na-badge" data-tooltip="${escHtml(info)}">-</span>`;
    }
    const cls = dustBadgeClass(g);
    const text = (g && g !== '-') ? `${escHtml(g)} (${val})` : `${val} ㎍/㎥`;
    let html = `<span class="dust-badge ${cls}">${text}</span>`;
    if (loc.dust && loc.dust.is_fallback) {
      const info = `1차 관측소(${loc.dust.primary_station}) 점검으로 인근 관측소(${loc.dust.station_used})에서 수집`;
      html += ` <span class="fallback-badge" title="${escHtml(info)}" data-tooltip="${escHtml(info)}">!</span>`;
    }
    if (loc.dust.received_at) html += `<div class="kept-note">${escHtml(formatKeptTime(loc.dust.received_at))}에 받은 값</div>`;
    return html;
  }

  function renderTemp(loc) {
    const mn = loc.temperature.min;
    const mx = loc.temperature.max;
    const fl = loc.temperature.feels_like;
    if (mn === '-' && mx === '-') return '-';
    let html = `<span class="temp-value"><span class="temp-min">${escHtml(String(mn))}</span><span class="temp-sep">~</span><span class="temp-max">${escHtml(String(mx))}</span></span>`;
    if (fl && fl !== '-') {
      html += `<div class="temp-feels">현재체감 <span class="feels-num">${escHtml(String(fl))}℃</span></div>`;
    }
    return html;
  }

  function renderWind(loc) {
    if (loc.wind.direction === '-') return '-';
    const dir = loc.wind.direction;
    const deg = WIND_ARROW_MAP[dir];
    const arrowHtml = (deg !== undefined)
      ? `<span class="wind-arrow" style="display:inline-block;transform:rotate(${deg}deg)">↑</span> `
      : '';
    return `<span class="wind-dir">${arrowHtml}${escHtml(dir)}</span><br><span class="wind-speed">${escHtml(loc.wind.speed)}</span>`;
  }

  // 강수형태 배지: 비는 기존처럼 수치만, 눈이 섞이면 눈임을 명확히 표시
  const PRECIP_BADGE = {
    '눈': '<span class="precip-type precip-snow">❄️ 눈</span>',
    '비/눈': '<span class="precip-type precip-mixed">🌨️ 비/눈</span>'
  };

  function renderRainAcc(loc) {
    const v = loc.rain_accumulated;
    if (!v || v === 0) return '-';
    const badge = PRECIP_BADGE[loc.rain_accumulated_type];
    if (!badge) return `<span class="rain-value">${v}mm</span>`;
    return `${badge}<br><span class="rain-value">${v}mm</span>`
      + '<br><span class="precip-sub">녹은 물 기준 강수량</span>';
  }

  function renderRainFcst(loc) {
    const rf = loc.rain_forecast;
    if (!rf || rf.length === 0) return '-';
    return rf.map(function (item) {
      let html = `<div class="rain-forecast-item">${escHtml(item.time_range)}`;
      const badge = PRECIP_BADGE[item.ptype];
      if (badge) {
        html += `<br>${badge}`;
        if (item.snow_text) html += `<br><span class="snow-value">적설 ${escHtml(item.snow_text)}</span>`;
        if (item.amount > 0) html += `<br><span class="precip-sub">강수량 ${item.amount}mm</span>`;
      } else {
        if (item.amount > 0) html += `<br><strong>${item.amount}mm</strong>`;
        if (item.snow_text) html += `<br><span class="snow-value">❄️ 적설 ${escHtml(item.snow_text)}</span>`;
      }
      return html + '</div>';
    }).join('');
  }

  // 특보 확인 상태. 실패했으면 { weather: 기상특보 실패 여부, when: 마지막 확인 시각 }, 정상이면 null
  function getAlertIssue() {
    const check = (latestWeatherData && latestWeatherData.alert_check) || {};
    const failed = ['weather', 'dust'].find(function (k) { return check[k] && check[k].ok === false; });
    return failed ? { weather: failed === 'weather', when: formatKeptTime(check[failed].checked_at) } : null;
  }

  function renderAlertCategory() {
    const issue = getAlertIssue();
    if (!issue) return '기상특보';
    const text = issue.weather ? '확인 못 함' + (issue.when ? ' · ' + issue.when + ' 내용' : '') : '미세먼지 경보 확인 못 함';
    return '기상특보<br>' + alertCheckButton(text);
  }

  function alertCheckButton(text) {
    return '<button type="button" class="alert-check-btn">' + escHtml(text) + ' ⓘ</button>';
  }

  function renderAlerts(loc) {
    const a = loc.alerts || [];
    const issue = getAlertIssue();
    // 기상특보를 확인하지 못했고 남겨 둔 이전 특보도 없으면 '없음(-)'과 구분해서 표시
    const unknownHtml = (issue && issue.weather && !a.some(function (item) { return item.checked_at; }))
      ? '<span class="alert-unknown">확인 못 함</span>' : '';
    if (a.length === 0) return unknownHtml || '-';
    return a.map(function (item) {
      if (typeof item === 'string') {
        return '<div class="alert-tag alert-tag-clickable ' + alertTagClass(item) + '" data-alert="' + escHtml(item) + '">' + escHtml(item) + '</div>';
      }
      var name = item.name || '';
      var status = item.status || '발효중';
      var effTime = item.effective_time || '';
      var isNew = item.is_new || false;
      var tagClass = alertTagClass(name);
      var statusClass = (status === '예정' || item.checked_at) ? 'alert-scheduled' : '';
      var checkedAttr = item.checked_at ? ' data-checked="' + escHtml(formatKeptTime(item.checked_at)) + '"' : '';
      var html = '<div class="alert-tag alert-tag-clickable ' + tagClass + ' ' + statusClass + '" data-alert="' + escHtml(name) + '"' + checkedAttr + '>';
      html += escHtml(name);
      if (isNew) {
        html += '<span class="alert-badge-new">NEW</span>';
      }
      if (status === '예정' && effTime) {
        html += '<span class="alert-eff-time">' + escHtml(effTime) + ' 발효</span>';
      }
      html += '</div>';
      return html;
    }).join('') + unknownHtml;
  }

  /* ======== 행 구조 정의 ======== */
  const DUST_INFO_ICON = '<span class="dust-info-icon" data-tooltip-dust="true" title="미세먼지 등급 기준">ℹ</span>';
  const TEMP_INFO_ICON = '<span class="temp-info-icon" data-tooltip-temp="true" title="기상청 체감온도 산출 안내">ℹ</span>';
  const ROW_DEFS = [
    { cat: '개황', rowspan: 2, sub: 'slot_1', render: renderOverview1, alertRow: false },
    { cat: null, sub: 'slot_2', render: renderOverview2, alertRow: false },
    { cat: '미세먼지', catHtml: '미세먼지 ' + DUST_INFO_ICON, rowspan: 2, sub: '미세', render: renderDustPM10, alertRow: false },
    { cat: null, sub: '초미세', render: renderDustPM25, alertRow: false },
    { cat: '기온(℃)', catHtml: '기온(℃) ' + TEMP_INFO_ICON, colspan: 2, sub: null, render: renderTemp, alertRow: false },
    { cat: '풍향/풍속', colspan: 2, sub: null, render: renderWind, alertRow: false },
    { cat: '일일 누적 강수량', colspan: 2, sub: null, render: renderRainAcc, alertRow: false },
    { cat: '일일 예상 강수량 (다음날 9시까지)', catHtml: '일일 예상 강수량<br><span style="font-size:0.73rem; color:var(--text-muted); font-weight:normal;">(다음날 9시까지)</span>', colspan: 2, sub: null, render: renderRainFcst, alertRow: false },
    { cat: '기상특보', catHtml: renderAlertCategory, colspan: 2, sub: null, render: renderAlerts, alertRow: true },
  ];

  const CALENDAR_ICON = '<svg class="weekly-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>';

  /* ======== 테이블 렌더링 ======== */
  function renderTable(data) {
    const locs = data.locations;
    const order = data.location_order || LOCATION_ORDER;
    let html = '';

    ROW_DEFS.forEach(function (def) {
      html += '<tr>';

      if (def.cat !== null) {
        let attrs = '';
        if (def.rowspan) attrs += ` rowspan="${def.rowspan}"`;
        if (def.colspan) attrs += ` colspan="${def.colspan}"`;
        const catLabel = typeof def.catHtml === 'function' ? def.catHtml() : (def.catHtml || escHtml(def.cat));
        html += `<td class="cat-main"${attrs}>${catLabel}</td>`;
      }

      if (def.sub !== null) {
        let subText = def.sub;
        if (def.sub === 'slot_1' || def.sub === 'slot_2') {
          const firstLocName = order[0] || LOCATION_ORDER[0];
          const firstLoc = (locs && locs[firstLocName]) ? locs[firstLocName] : {};
          const labels = firstLoc.overview_labels || (firstLoc.overview_slot === 'PM' ? ['금일 오후', '다음날 오전'] : ['금일 오전', '금일 오후']);
          subText = (def.sub === 'slot_1') ? labels[0] : labels[1];
        }
        html += `<td class="cat-sub">${escHtml(subText)}</td>`;
      }

      order.forEach(function (locName) {
        const loc = locs[locName];
        let cellClass = 'cell-data';
        if (def.alertRow && loc && loc.alerts && loc.alerts.length > 0) {
          cellClass += ' alert-cell';
        }
        html += `<td class="${cellClass}">`;
        if (loc) {
          html += def.render(loc);
        } else {
          html += '-';
        }
        html += '</td>';
      });

      html += '</tr>';
    });

    $body.innerHTML = html;

    if ($tfoot) {
      $tfoot.innerHTML = '<tr class="tfoot-row"><td colspan="2" class="tfoot-label">시간별·주간예보</td>'
        + order.map(function (name) {
          return `<td class="tfoot-loc-cell"><button type="button" class="weekly-btn" data-weekly-loc="${escHtml(name)}" title="${escHtml(name)} 시간대별 날씨와 주간예보">${CALENDAR_ICON}<span>보기</span></button></td>`;
        }).join('') + '</tr>';
    }
  }

  /* ======== 모바일 A안 대시보드 렌더링 ======== */
  function resolveInitialMobileLoc(data) {
    const order = data.location_order || LOCATION_ORDER;
    const locs = data.locations || {};
    if (selectedMobileLoc && locs[selectedMobileLoc]) {
      return selectedMobileLoc;
    }
    try {
      const saved = localStorage.getItem(STORAGE_MOBILE_LOC);
      if (saved && locs[saved]) {
        selectedMobileLoc = saved;
        return saved;
      }
    } catch (e) {}
    selectedMobileLoc = order.find(function (name) { return !!locs[name]; }) || order[0] || LOCATION_ORDER[0];
    return selectedMobileLoc;
  }

  function scrollActiveChipIntoView(behavior) {
    if (!$mLocChips) return;
    const activeChip = $mLocChips.querySelector('.m-loc-chip.active');
    if (activeChip && typeof activeChip.scrollIntoView === 'function') {
      activeChip.scrollIntoView({ behavior: behavior || 'smooth', inline: 'center', block: 'nearest' });
    }
  }

  function selectMobileLoc(locName, scrollTop) {
    if (!latestWeatherData || !latestWeatherData.locations || !latestWeatherData.locations[locName]) return;
    selectedMobileLoc = locName;
    try {
      localStorage.setItem(STORAGE_MOBILE_LOC, locName);
    } catch (e) {}
    renderMobileDashboard(latestWeatherData, { chipScrollBehavior: 'smooth' });
    if (scrollTop) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  function renderMobileDustVal(grade, val) {
    if (val === '-' || val == null) {
      return '<span class="dust-na-badge">점검중</span>';
    }
    const cls = dustBadgeClass(grade);
    const label = (grade && grade !== '-') ? `${escHtml(grade)} ${escHtml(String(val))}` : `${escHtml(String(val))}`;
    return `<span class="dust-badge ${cls}">${label}</span>`;
  }

  function renderMobileRainAcc(loc) {
    const v = loc.rain_accumulated;
    if (!v || v === 0) {
      return '<div class="m-rain-acc">누적: 0mm</div>';
    }
    const badge = PRECIP_BADGE[loc.rain_accumulated_type] || '';
    const sub = badge ? ' <span class="precip-sub">(녹은 물)</span>' : '';
    return `<div class="m-rain-acc has-rain">누적: ${badge ? badge + ' ' : ''}${escHtml(String(v))}mm${sub}</div>`;
  }

  function renderMobileRainFcst(loc) {
    const rf = loc.rain_forecast;
    if (!rf || rf.length === 0) {
      return '<div class="m-rain-fcst-list"><span>예상: 강수 예보 없음</span></div>';
    }
    const items = rf.map(function (item) {
      const badge = PRECIP_BADGE[item.ptype] || '';
      const parts = [escHtml(item.time_range)];
      if (badge) parts.push(badge);
      if (item.snow_text) parts.push(`<span class="snow-value">적설 ${escHtml(item.snow_text)}</span>`);
      if (item.amount > 0) parts.push(`<strong style="color:var(--accent);">${escHtml(String(item.amount))}mm</strong>`);
      return `<div>${parts.join(' · ')}</div>`;
    }).join('');
    return `<div class="m-rain-fcst-list">${items}</div>`;
  }

  function renderMobileDashboard(data, options) {
    if (!$mLocChips || !$mMainContent || !data || !data.locations) return;

    const locs = data.locations;
    const order = data.location_order || LOCATION_ORDER;
    const activeLocName = resolveInitialMobileLoc(data);
    const loc = locs[activeLocName];
    if (!loc) return;

    // 1. 8개 지역 칩 렌더링
    const chipsHtml = order.map(function (name) {
      const item = locs[name];
      if (!item) return '';
      const isActive = name === activeLocName;
      const ov1 = item.overview_1 || item.overview || '-';
      const emoji = getWeatherEmoji(ov1);
      const curTemp = (item.temperature && item.temperature.current && item.temperature.current !== '-')
        ? item.temperature.current + '°'
        : (item.temperature && item.temperature.max && item.temperature.max !== '-' ? item.temperature.max + '°' : '');
      const hasAlert = item.alerts && item.alerts.length > 0;
      return `
        <button type="button" class="m-loc-chip${isActive ? ' active' : ''}" data-m-loc="${escHtml(name)}" aria-pressed="${isActive ? 'true' : 'false'}">
          <span>${emoji}</span>
          <span>${escHtml(name)}</span>
          ${curTemp ? `<span class="m-chip-temp">${escHtml(curTemp)}</span>` : ''}
          ${hasAlert ? '<span class="m-chip-alert-dot" aria-label="기상특보 발효"></span>' : ''}
        </button>
      `;
    }).join('');
    $mLocChips.innerHTML = chipsHtml;

    // 2. 선택 지역 히어로 카드 데이터 준비
    const ov1 = loc.overview_1 || loc.overview || '-';
    const ov2 = loc.overview_2 || loc.overview || '-';
    const ovLabels = loc.overview_labels || (loc.overview_slot === 'PM' ? ['금일 오후', '다음날 오전'] : ['금일 오전', '금일 오후']);
    const heroEmoji = getWeatherEmoji(ov1) || '🌤️';
    const tempCur = loc.temperature ? loc.temperature.current : '-';
    const tempMin = loc.temperature ? loc.temperature.min : '-';
    const tempMax = loc.temperature ? loc.temperature.max : '-';
    const tempFeels = loc.temperature ? loc.temperature.feels_like : '-';
    const summaryText = loc.forecast_summary || `${activeLocName} 기상 정보입니다.`;

    const hasCurTemp = tempCur && tempCur !== '-';
    const tempRangeHtml = (tempMin !== '-' || tempMax !== '-')
      ? `<span class="m-hero-temp-range"><span class="m-temp-min">최저 ${escHtml(String(tempMin))}°</span><span class="m-temp-slash">/</span><span class="m-temp-max">최고 ${escHtml(String(tempMax))}°</span></span>`
      : '';
    const feelsHtml = (tempFeels && tempFeels !== '-')
      ? `<div class="m-hero-feels">현재 체감 <span class="m-feels-num">${escHtml(String(tempFeels))}℃</span> ${TEMP_INFO_ICON}</div>`
      : '';
    const weeklyBtnHtml = `<button type="button" class="m-weekly-btn" data-m-act="weekly">📅 ${escHtml(activeLocName)} 주간 기상예보 보기 (7일) <span>→</span></button>`;

    // 3. 기상특보 섹션
    const hasAlerts = loc.alerts && loc.alerts.length > 0;
    const alertIssue = getAlertIssue();
    const keptAlert = hasAlerts && loc.alerts.find(function (a) { return a.checked_at; });
    const allKept = hasAlerts && loc.alerts.every(function (a) { return a.checked_at; });
    const alertTitle = allKept
      ? `⚠️ 기상특보 · ${escHtml(formatKeptTime(keptAlert.checked_at))}에 확인한 내용`
      : '⚠️ 발효 · 예정 기상특보 (탭하여 발표 기준 확인)';
    const alertIssueText = !alertIssue ? '' : (alertIssue.weather ? '지금은 특보를 확인하지 못했습니다.' : '미세먼지 경보는 확인하지 못했습니다.')
      + (keptAlert ? ' 점선 표시는 그사이 해제되거나 바뀌었을 수 있습니다.' : '');
    const alertSectionHtml = hasAlerts
      ? `
        <section class="m-alert-card" aria-label="기상특보">
          <div class="m-alert-card-title">${alertTitle}</div>
          <div class="m-alert-tags-wrap">${renderAlerts(loc)}</div>
          ${alertIssueText ? `<div class="kept-note">${alertIssueText}</div>` : ''}
        </section>
      `
      : '';

    // 4. 풍향/풍속
    const windDir = (loc.wind && loc.wind.direction && loc.wind.direction !== '-') ? loc.wind.direction : '-';
    const windSpeed = (loc.wind && loc.wind.speed && loc.wind.speed !== '-') ? loc.wind.speed : '-';
    const windDeg = WIND_ARROW_MAP[windDir];
    const windArrowHtml = (windDeg !== undefined)
      ? `<span class="wind-arrow" style="display:inline-block;transform:rotate(${windDeg}deg)">↑</span>`
      : '';

    // 5. 미세먼지 백업 관측소 안내
    const dustFallbackHtml = (loc.dust && loc.dust.is_fallback && loc.dust.station_used)
      ? `<div class="m-fallback-note">※ 인근 관측소(${escHtml(loc.dust.station_used)}) 측정</div>`
      : '';

    const dustKeptHtml = (loc.dust && loc.dust.received_at)
      ? `<div class="kept-note">※ ${escHtml(formatKeptTime(loc.dust.received_at))}에 받은 값</div>`
      : '';

    // 6. 8개 지역 한눈에 비교 리스트
    const compareRowsHtml = order.map(function (name) {
      const item = locs[name];
      if (!item) return '';
      const isActive = name === activeLocName;
      const itemOv = item.overview_1 || item.overview || '-';
      const itemEmoji = getWeatherEmoji(itemOv);
      const itemMin = item.temperature ? item.temperature.min : '-';
      const itemMax = item.temperature ? item.temperature.max : '-';
      const itemHasAlert = item.alerts && item.alerts.length > 0;
      const dustGrade = (item.dust && item.dust.pm25_grade && item.dust.pm25_grade !== '-')
        ? item.dust.pm25_grade
        : (item.dust && item.dust.pm10_grade && item.dust.pm10_grade !== '-' ? item.dust.pm10_grade : '-');
      const dustHtml = dustGrade !== '-'
        ? `<span class="dust-badge ${dustBadgeClass(dustGrade)}">${escHtml(dustGrade)}</span>`
        : '<span class="dust-na-badge">-</span>';

      return `
        <button type="button" class="m-compare-row${isActive ? ' active' : ''}" data-m-compare-loc="${escHtml(name)}">
          <span class="m-compare-loc">
            <span>${escHtml(name)}</span>
            ${itemHasAlert ? '<span class="m-compare-alert-dot" aria-label="특보"></span>' : ''}
          </span>
          <span class="m-compare-ov"><span>${itemEmoji}</span><span>${escHtml(itemOv)}</span></span>
          <span class="m-compare-temp">
            <span class="m-temp-min">${escHtml(String(itemMin))}°</span><span class="m-temp-slash">/</span><span class="m-temp-max">${escHtml(String(itemMax))}°</span>
          </span>
          <span class="m-compare-dust">${dustHtml}</span>
        </button>
      `;
    }).join('');

    const noAlertStripHtml = !hasAlerts
      ? `
        <div class="m-no-alert-strip">
          <span>⚠️ 기상특보</span>
          ${alertIssue && alertIssue.weather
            ? alertCheckButton('특보 확인 못 함')
            : `<span class="m-no-alert-badge">발효 중인 특보 없음</span>${alertIssue ? alertCheckButton('미세먼지 경보 확인 못 함') : ''}`}
        </div>
      `
      : '';

    $mMainContent.innerHTML = `
      <section class="m-hero-card" id="m-hero-card" aria-label="${escHtml(activeLocName)} 현재 기상 요약">
        <div class="m-hero-top">
          <div>
            <div class="m-hero-loc-row">
              <h2 class="m-hero-loc-name">${escHtml(activeLocName)}</h2>
              <span class="m-hero-overview-pill">${escHtml(ov1)}</span>
            </div>
            <div class="m-hero-temp-row">
              ${hasCurTemp ? `<span class="m-hero-temp-current">${escHtml(String(tempCur))}℃</span>` : ''}
              ${tempRangeHtml}
            </div>
            ${feelsHtml}
          </div>
          <div class="m-hero-emoji" aria-hidden="true">${heroEmoji}</div>
        </div>
        <div class="m-summary-box">${escHtml(summaryText)}</div>
        ${weeklyBtnHtml}
      </section>

      ${alertSectionHtml}

      <section class="m-hourly-card" id="m-hourly" aria-label="시간대별 날씨"></section>

      <section class="m-metrics-grid" aria-label="상세 기상 지표">
        <div class="m-metric-card">
          <div class="m-metric-head">
            <span class="m-metric-label">🌤️ 시간대별 개황</span>
          </div>
          <div class="m-kv-list">
            <div class="m-kv-row">
              <span class="m-kv-key">${escHtml(ovLabels[0])}</span>
              <span class="m-kv-val">${getWeatherEmoji(ov1)} ${escHtml(ov1)}</span>
            </div>
            <div class="m-kv-row">
              <span class="m-kv-key">${escHtml(ovLabels[1])}</span>
              <span class="m-kv-val">${getWeatherEmoji(ov2)} ${escHtml(ov2)}</span>
            </div>
          </div>
        </div>

        <div class="m-metric-card">
          <div class="m-metric-head">
            <span class="m-metric-label">😷 미세먼지</span>
            ${DUST_INFO_ICON}
          </div>
          <div class="m-kv-list">
            <div class="m-kv-row">
              <span class="m-kv-key">미세</span>
              <span>${renderMobileDustVal(loc.dust && loc.dust.pm10_grade, loc.dust && loc.dust.pm10)}</span>
            </div>
            <div class="m-kv-row">
              <span class="m-kv-key">초미세</span>
              <span>${renderMobileDustVal(loc.dust && loc.dust.pm25_grade, loc.dust && loc.dust.pm25)}</span>
            </div>
          </div>
          ${dustFallbackHtml}
          ${dustKeptHtml}
        </div>

        <div class="m-metric-card">
          <div class="m-metric-head">
            <span class="m-metric-label">💨 풍향 / 풍속</span>
          </div>
          <div class="m-wind-main">${windArrowHtml}<span>${escHtml(windDir)}</span></div>
          <div class="m-wind-sub">${escHtml(windSpeed)}</div>
        </div>

        <div class="m-metric-card">
          <div class="m-metric-head">
            <span class="m-metric-label">☔ 강수량</span>
          </div>
          ${renderMobileRainAcc(loc)}
          ${renderMobileRainFcst(loc)}
        </div>
      </section>

      ${noAlertStripHtml}

      <section class="m-compare-card" aria-label="8개 지역 한눈에 비교">
        <div class="m-compare-head">
          <span class="m-compare-title">📍 8개 지역 한눈에 비교</span>
          <button type="button" class="m-compare-pc-pill" data-m-act="pc-view">🖥️ PC 표</button>
        </div>
        <div class="m-compare-list">${compareRowsHtml}</div>
      </section>
    `;

    renderMobileHourly();
    scrollActiveChipIntoView(options && options.chipScrollBehavior ? options.chipScrollBehavior : 'auto');
  }

  // 모바일 칩 / 메인 영역 이벤트 위임
  if ($mLocChips) {
    $mLocChips.addEventListener('click', function (e) {
      const btn = e.target.closest('[data-m-loc]');
      if (!btn) return;
      selectMobileLoc(btn.getAttribute('data-m-loc'), false);
    });
  }

  if ($mMainContent) {
    $mMainContent.addEventListener('click', function (e) {
      const compareBtn = e.target.closest('[data-m-compare-loc]');
      if (compareBtn) {
        selectMobileLoc(compareBtn.getAttribute('data-m-compare-loc'), true);
        return;
      }
      const actBtn = e.target.closest('[data-m-act]');
      if (!actBtn) return;
      const act = actBtn.getAttribute('data-m-act');
      if (act === 'weekly') openWeeklyModal(selectedMobileLoc);
      else if (act === 'pc-view') setViewMode('pc');
    });

    // 히어로 카드 좌우 스와이프로 인접 지역 이동
    let swipeStartX = 0;
    let swipeStartY = 0;
    let swipeTracking = false;
    $mMainContent.addEventListener('touchstart', function (e) {
      if (!e.target.closest('#m-hero-card') || e.touches.length !== 1) return;
      swipeStartX = e.touches[0].clientX;
      swipeStartY = e.touches[0].clientY;
      swipeTracking = true;
    }, { passive: true });
    $mMainContent.addEventListener('touchend', function (e) {
      if (!swipeTracking || !latestWeatherData || !e.changedTouches || e.changedTouches.length !== 1) return;
      swipeTracking = false;
      const dx = e.changedTouches[0].clientX - swipeStartX;
      const dy = e.changedTouches[0].clientY - swipeStartY;
      if (Math.abs(dx) < 55 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      const order = latestWeatherData.location_order || LOCATION_ORDER;
      const idx = order.indexOf(selectedMobileLoc);
      if (idx === -1) return;
      const nextIdx = dx < 0 ? (idx + 1) % order.length : (idx - 1 + order.length) % order.length;
      selectMobileLoc(order[nextIdx], false);
    }, { passive: true });
  }

  /* ======== 메타 업데이트 및 API 장애 배지 감지 ======== */
  function updateMeta(data) {
    if (data.date_display && data.day_of_week) {
      const titleText = data.date_display + '.(' + data.day_of_week + ') 기상예보';
      if ($mainTitle) $mainTitle.textContent = titleText;
      if ($mMainTitle) $mMainTitle.textContent = titleText;
    }
    updateTimeBadge();

    currentApiStatus = data.api_status || null;
    if ($apiBadge || $mApiBadge) {
      if (currentApiStatus && currentApiStatus.code && currentApiStatus.code !== 'OK') {
        // 실패한 서비스가 에어코리아인데 '기상청'이라고 표기하던 문제 수정
        const failedSvc = currentApiStatus.failed_services || [];
        const svcLabel = failedSvc.length === 0
          ? '공공데이터포털 API'
          : (failedSvc.length === 1
              ? failedSvc[0]
              : failedSvc[0] + ' 외 ' + (failedSvc.length - 1) + '건');
        const isErr = currentApiStatus.code === 'ERROR';
        const badgeText = isErr ? ('🚨 ' + svcLabel + ' 장애 발생') : ('⚠️ ' + svcLabel + ' 응답 지연');

        if ($apiBadge) {
          $apiBadge.style.display = 'inline-flex';
          $apiBadge.classList.toggle('error', isErr);
          $apiBadge.textContent = badgeText;
        }
        if ($mApiBadge) {
          $mApiBadge.style.display = 'flex';
          $mApiBadge.classList.toggle('error', isErr);
          $mApiBadge.innerHTML = '<span>' + escHtml(badgeText) + '</span><span>상세 ›</span>';
        }
      } else {
        if ($apiBadge) $apiBadge.style.display = 'none';
        if ($mApiBadge) $mApiBadge.style.display = 'none';
      }
    }

    updateObsNote(data);
  }

  // 기준 시각. 갱신한 지 오래되면 주황색으로 바꾸고 지난 시간을 함께 표시
  function updateTimeBadge() {
    if (!latestWeatherData || !latestWeatherData.time_display) return;
    const hours = lastUpdatedAtTimestamp ? Math.floor((Date.now() - lastUpdatedAtTimestamp) / 3600000) : 0;
    const isStale = hours >= STALE_HOURS;
    const ago = hours < 24 ? hours + '시간 전' : Math.floor(hours / 24) + '일 전';
    [$time, $mTime].forEach(function (el) {
      if (!el) return;
      el.textContent = latestWeatherData.time_display + ' 기준' + (isStale ? ' · ' + ago : '');
      el.classList.toggle('stale', isStale);
    });
  }

  /* ======== 관측소 값 대신 격자값을 쓴 지역 안내 ======== */
  function getGridObs(data) {
    const locs = (data && data.locations) || {};
    const order = ((data && data.location_order) || LOCATION_ORDER).filter(function (n) { return locs[n]; });
    const names = order.filter(function (n) { return locs[n].grid_obs_hour; });
    const hours = names.map(function (n) { return locs[n].grid_obs_hour; });
    const sameHour = hours.every(function (h) { return h === hours[0]; });
    return { names: names, isAll: names.length === order.length, hour: sameHour && hours.length ? hours[0] + '시 ' : '' };
  }

  function updateObsNote(data) {
    const grid = getGridObs(data);
    let who = '';
    if (!grid.isAll) {
      who = (grid.names.length > 2 ? grid.names[0] + ' 외 ' + (grid.names.length - 1) + '곳' : grid.names.join('·')) + ' ';
    }
    $obsNotes.forEach(function (el) {
      el.style.display = grid.names.length ? '' : 'none';
      el.textContent = who + '관측소 값 없음 · ' + grid.hour + '격자값 ⓘ';
    });
  }

  /* ======== 데스크톱 알림 ======== */
  function requestNotificationPermission() {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  }

  function sendDesktopNotification(title, body) {
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(title, { body: body, icon: '/favicon.ico' });
      } catch (e) {}
    }
  }

  /* ======== 데이터 로드 (화면 렌더링 전용) ======== */
  function loadData(onSuccess) {
    const targetUrl = DATA_URL + '?t=' + Date.now();

    return fetch(targetUrl, { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        if (!data || !data.locations || Object.keys(data.locations).length === 0) {
          if (!currentUpdatedAt) {
            $body.innerHTML = '<tr><td colspan="10" class="loading-cell">아직 수집된 데이터가 없습니다. 잠시 후 다시 시도해 주세요.</td></tr>';
            if ($mMainContent) {
              $mMainContent.innerHTML = '<div class="m-loading-card">아직 수집된 데이터가 없습니다. 잠시 후 다시 시도해 주세요.</div>';
            }
          }
          return null;
        }

        latestWeatherData = data;
        currentUpdatedAt = data.updated_at || '';
        if (currentUpdatedAt) {
          const parsed = new Date(currentUpdatedAt).getTime();
          if (!isNaN(parsed)) lastUpdatedAtTimestamp = parsed;
        }

        updateMeta(data);
        renderTable(data);
        updateHeaderTooltips(data);
        renderMobileDashboard(data);
        updateButtonState();
        loadDetail();

        if (onSuccess) onSuccess(data);
        return data;
      })
      .catch(function (err) {
        console.error('데이터 로드 실패:', err);
        if (!currentUpdatedAt) {
          $body.innerHTML = '<tr><td colspan="10" class="error-cell">⚠️ 데이터를 불러올 수 없습니다.</td></tr>';
          if ($mMainContent) {
            $mMainContent.innerHTML = '<div class="m-loading-card error-cell">⚠️ 데이터를 불러올 수 없습니다.</div>';
          }
        }
        return null;
      });
  }

  /* ======== 헤더 툴팁 렌더링 (방안 C 한줄 기상예보) ======== */
  function updateHeaderTooltips(data) {
    const locs = data.locations;
    const order = data.location_order || LOCATION_ORDER;
    const $thList = document.querySelectorAll('#weather-table thead .th-loc');

    $thList.forEach(function ($th, index) {
      const locName = order[index];
      if (!locName || !locs[locName]) return;

      const loc = locs[locName];
      const summary = loc.forecast_summary || `${locName} 기상 정보입니다.`;

      $th.innerHTML = `
        <div class="th-loc-container">
          <span>${escHtml(locName)}</span>
          <button class="summary-tooltip-btn" aria-label="${escHtml(locName)} 한줄 예보 보기" title="한줄 기상예보 보기">💬</button>
          <div class="summary-tooltip-card">
            ${escHtml(summary)}
          </div>
        </div>
      `;
    });

    // 터치 / 클릭 이벤트 등록 (모바일 및 클릭 대응)
    document.querySelectorAll('.th-loc-container').forEach(function (container) {
      const btn = container.querySelector('.summary-tooltip-btn');
      if (!btn) return;

      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        const isActive = container.classList.contains('active');

        // 다른 툴팁 닫기
        document.querySelectorAll('.th-loc-container').forEach(function (c) {
          c.classList.remove('active');
        });

        if (!isActive) {
          container.classList.add('active');
        }
      });
    });
  }

  // 바깥 영역 클릭 시 열려있는 툴팁 닫기
  document.addEventListener('click', function () {
    document.querySelectorAll('.th-loc-container').forEach(function (c) {
      c.classList.remove('active');
    });
  });


  /* ======== 토스트 알림 ======== */
  let toastTimer = null;
  function showToast(msg, type, duration) {
    if (!$toast) return;
    $toast.textContent = msg;
    $toast.className = 'toast show ' + (type || '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      if ($toast) $toast.className = 'toast';
    }, duration || 4000);
  }

  /* ======== 스마트 폴링 (2단계 갱신 & 배포 반영 최종 검증) ======== */
  function startPolling(startedAt) {
    isPolling = true;
    isDeployWaiting = false;
    pollingStartUpdatedAt = currentUpdatedAt;
    updateButtonState();

    clearInterval(pollIntervalId);
    clearInterval(deployCheckIntervalId);
    clearTimeout(pollTimeoutId);

    // 1단계: GitHub API(CHECK_URL)로 저장소 수집 완료 여부 체크
    pollIntervalId = setInterval(function () {
      if (isDeployWaiting) return;

      fetch(CHECK_URL + '?t=' + Date.now(), { cache: 'no-store' })
        .then(function (res) { return res.json(); })
        .then(function (result) {
          if (result.updated_at && pollingStartUpdatedAt && result.updated_at !== pollingStartUpdatedAt) {
            // 1단계 성공: 수집 완료 감지 ➔ 2단계 최신 데이터 반영 검증 전환
            isDeployWaiting = true;
            clearTimeout(pollTimeoutId); // 이후는 배포 반영 단계의 자체 제한시간(2분)을 따른다
            updateButtonState();
            showToast('🚀 데이터 수집 완료! 최신 데이터 반영 중...', 'info', 10000);
            startDeployVerification();
          }
        })
        .catch(function (err) {
          console.warn('폴링 체크 실패:', err);
        });
    }, POLL_INTERVAL_MS);

    // 요청 시점 기준 3분 타임아웃 (F5로 복원된 경우 남은 시간만 대기)
    pollTimeoutId = setTimeout(function () {
      if (isPolling) {
        stopPolling(false);
        loadData(); // API 장애 배지 등 최신 상태 반영
        showToast('⚠️ 데이터 수집이 지연되어 갱신하지 못했습니다. 기존 데이터를 유지합니다. 잠시 후 다시 시도해 주세요.', 'error', 8000);
      }
    }, Math.max(0, POLL_TIMEOUT_MS - (Date.now() - startedAt)));
  }

  // 2단계: 실제 static data/weather.json 파일에 새 updated_at 이 반영될 때까지 5초 간격 검증
  function startDeployVerification() {
    clearInterval(pollIntervalId);
    clearInterval(deployCheckIntervalId);

    let attempts = 0;
    const maxAttempts = 24; // 5초 * 24회 = 최대 2분 대기

    deployCheckIntervalId = setInterval(function () {
      attempts++;
      fetch(DATA_URL + '?t=' + Date.now(), { cache: 'no-store' })
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        })
        .then(function (data) {
          if (data.updated_at && pollingStartUpdatedAt && data.updated_at !== pollingStartUpdatedAt) {
            // 정적 서버에 최신 파일 실제 반영 완료!
            clearInterval(deployCheckIntervalId);
            loadData(function () {
              stopPolling(true);
            });
          } else if (attempts >= maxAttempts) {
            clearInterval(deployCheckIntervalId);
            loadData(function () {
              stopPolling(true);
            });
          }
        })
        .catch(function () {
          if (attempts >= maxAttempts) {
            clearInterval(deployCheckIntervalId);
            stopPolling(false);
          }
        });
    }, 5000);
  }

  /* ======== 알림 소리 ======== */
  function initAudioContext() {
    try {
      const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtxClass) return;
      if (!audioCtx) {
        audioCtx = new AudioCtxClass();
      }
      if (audioCtx.state === 'suspended') {
        audioCtx.resume();
      }
    } catch (e) {}
  }

  function playNotificationSound() {
    try {
      initAudioContext();
      if (!audioCtx) return;

      const playNote = function (freq, startTime, duration) {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, startTime);
        gain.gain.setValueAtTime(0.15, startTime);
        gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(startTime);
        osc.stop(startTime + duration);
      };

      const now = audioCtx.currentTime;
      playNote(523.25, now, 0.2);        // C5
      playNote(659.25, now + 0.12, 0.2);  // E5
      playNote(783.99, now + 0.24, 0.45); // G5
    } catch (e) {}
  }

  function stopPolling(isSuccess) {
    isPolling = false;
    isDeployWaiting = false;
    clearInterval(pollIntervalId);
    clearInterval(deployCheckIntervalId);
    clearTimeout(pollTimeoutId);
    localStorage.removeItem('weather_refresh_started_at');
    updateButtonState();

    if (isSuccess) {
      playNotificationSound();
      showToast('🎉 최신 날씨 데이터로 갱신이 완료되었습니다!', 'success', 5000);
      sendDesktopNotification('기상예보 대시보드', '🎉 8개 지역 날씨 데이터 갱신이 완료되었습니다!');
    }
  }

  /* ======== 갱신 버튼 이벤트 (응답 검증 로직 호환성 개선) ======== */
  function handleRefresh() {
    if (isPolling || ($btn && $btn.disabled)) return;

    initAudioContext();
    requestNotificationPermission();

    isPolling = true;
    updateButtonState();

    fetch(TRIGGER_URL, { method: 'POST' })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data.message || data.success === true || data.status === 'ok') {
          const startedAt = Date.now();
          localStorage.setItem('weather_refresh_started_at', String(startedAt));
          showToast('⌛ 갱신 요청 완료! 기상청 데이터 수집 중... (약 1~3분 소요)', 'info', 6000);
          startPolling(startedAt);
        } else {
          showToast('⚠️ ' + (data.error || '알 수 없는 오류'), 'error');
          isPolling = false;
          localStorage.removeItem('weather_refresh_started_at');
          updateButtonState();
        }
      })
      .catch(function () {
        showToast('⚠️ 갱신 요청 실패', 'error');
        isPolling = false;
        localStorage.removeItem('weather_refresh_started_at');
        updateButtonState();
      });
  }

  /* ======== README 모달 관리 및 이하 기존 코드 생략 없이 동일 유지 ======== */
  const $readmeBtn = document.getElementById('readme-btn');
  const $readmeModal = document.getElementById('readme-modal');
  const $modalCloseBtn = document.getElementById('modal-close-btn');
  const $modalBody = document.getElementById('modal-body');
  let readmeLoaded = false;

  function simpleMarkdownToHtml(md) {
    let html = md
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/^### (.*$)/gim, '<h3>$1</h3>')
      .replace(/^## (.*$)/gim, '<h2>$1</h2>')
      .replace(/^# (.*$)/gim, '<h1>$1</h1>')
      .replace(/^&gt; (.*$)/gim, '<blockquote>$1</blockquote>')
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/^---$/gim, '<hr>');

    const lines = html.split('\n');
    let inTable = false;
    let tableHtml = '';
    let resultLines = [];

    lines.forEach(function (line) {
      if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
        if (!inTable) {
          inTable = true;
          tableHtml = '<table>';
        }
        const cells = line.split('|').slice(1, -1).map(function (c) { return c.trim(); });
        if (line.includes('---')) return;
        if (tableHtml === '<table>') {
          tableHtml += '<thead><tr>' + cells.map(function (c) { return '<th>' + c + '</th>'; }).join('') + '</tr></thead><tbody>';
        } else {
          tableHtml += '<tr>' + cells.map(function (c) { return '<td>' + c + '</td>'; }).join('') + '</tr>';
        }
      } else {
        if (inTable) {
          inTable = false;
          tableHtml += '</tbody></table>';
          resultLines.push(tableHtml);
          tableHtml = '';
        }
        if (line.trim().startsWith('- ')) {
          resultLines.push('<ul><li>' + line.trim().substring(2) + '</li></ul>');
        } else if (line.trim().length > 0 && !line.trim().startsWith('<h') && !line.trim().startsWith('<hr')) {
          resultLines.push('<p>' + line + '</p>');
        } else {
          resultLines.push(line);
        }
      }
    });
    if (inTable) {
      tableHtml += '</tbody></table>';
      resultLines.push(tableHtml);
    }

    return '<div class="markdown-body">' + resultLines.join('\n') + '</div>';
  }

  function loadReadme() {
    if (readmeLoaded) return;
    fetch('data/readme.txt?t=' + Date.now())
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .then(function (text) {
        if (text.includes('NOT_FOUND') || text.includes('could not be found')) {
          throw new Error('Not found');
        }
        $modalBody.innerHTML = simpleMarkdownToHtml(text);
        readmeLoaded = true;
      })
      .catch(function () {
        fetch('README.md?t=' + Date.now())
          .then(function (res) { return res.text(); })
          .then(function (text) {
            $modalBody.innerHTML = simpleMarkdownToHtml(text);
            readmeLoaded = true;
          })
          .catch(function () {
            $modalBody.innerHTML = '<p class="error-cell">⚠️ README 안내 파일을 불러올 수 없습니다.</p>';
          });
      });
  }

  function openModal(skipReadme) {
    $readmeModal.classList.add('show');
    $readmeModal.removeAttribute('aria-hidden');
    document.body.style.overflow = 'hidden';
    if (!skipReadme) loadReadme();
    if ($modalCloseBtn) {
      setTimeout(function () { $modalCloseBtn.focus(); }, 50);
    }
  }

  function closeModal() {
    if (document.activeElement && $readmeModal.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    $readmeModal.classList.remove('show');
    $readmeModal.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
  }

  function openReadmeModal() {
    readmeLoaded = false;
    const titleEl = document.getElementById('modal-title-text');
    if (titleEl) titleEl.textContent = '📖 프로젝트 안내 (README)';
    openModal();
  }

  if ($readmeBtn && $readmeModal) {
    $readmeBtn.addEventListener('click', openReadmeModal);
    if ($mReadmeBtn) $mReadmeBtn.addEventListener('click', openReadmeModal);
    if ($modalCloseBtn) $modalCloseBtn.addEventListener('click', closeModal);
    $readmeModal.addEventListener('click', function (e) {
      if (e.target === $readmeModal) closeModal();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && $readmeModal.classList.contains('show')) closeModal();
    });
  }

  /* ======== 데이터 진단 모달 & 로직 ======== */
  const $diagBtn = document.getElementById('diag-btn');
  const $diagModal = document.getElementById('diag-modal');
  const $diagModalCloseBtn = document.getElementById('diag-modal-close-btn');
  const $diagModalBody = document.getElementById('diag-modal-body');

  function openDiagModal() {
    if (!$diagModal) return;
    $diagModal.classList.add('show');
    $diagModal.removeAttribute('aria-hidden');
    document.body.style.overflow = 'hidden';
    runDiagnosis();
  }

  function closeDiagModal() {
    if (!$diagModal) return;
    if (document.activeElement && $diagModal.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    $diagModal.classList.remove('show');
    $diagModal.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
  }

  function runDiagnosis() {
    if (!$diagModalBody) return;
    if ($diagBtn) $diagBtn.classList.add('loading');
    if ($mDiagBtn) $mDiagBtn.classList.add('loading');

    $diagModalBody.innerHTML = `
      <div class="loading-cell">
        <div class="loading-spinner"></div>
        <span>공공데이터 7개 API 실시간 상태를 측정하는 중입니다...</span>
      </div>
    `;

    fetch('/data/api_diag_result.json?t=' + Date.now())
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if ($diagBtn) $diagBtn.classList.remove('loading');
        if ($mDiagBtn) $mDiagBtn.classList.remove('loading');
        if (!data || !data.results) {
          $diagModalBody.innerHTML = '<p style="text-align:center; padding:1rem; color:var(--text-muted);">진단 데이터 응답 형식이 올바르지 않습니다.</p>';
          return;
        }

        let html = '<div class="diag-list">';
        data.results.forEach(function (item) {
          const badgeClass = item.ok ? 'ok' : 'fail';
          const badgeText = item.ok ? '✓ 정상' : '✗ 지연/오류';
          html += `
            <div class="diag-item">
              <span class="diag-item-name">${item.name}</span>
              <div class="diag-item-meta">
                <span class="diag-elapsed">${Number(item.elapsed).toFixed(2)}s</span>
                <span class="diag-badge ${badgeClass}">${badgeText}</span>
              </div>
            </div>
          `;
        });
        html += '</div>';

        const summaryClass = data.all_ok ? 'ok' : 'warn';
        const summaryText = data.all_ok
          ? '✅ [ALL OK] 모든 공공데이터 API 서비스가 정상 응답을 반환했습니다.'
          : '⚠️ 일부 API 서비스 응답 지연 또는 장애가 발생했습니다.';

        html += `<div class="diag-summary-box ${summaryClass}">${summaryText}</div>`;
        $diagModalBody.innerHTML = html;
      })
      .catch(function (err) {
        if ($diagBtn) $diagBtn.classList.remove('loading');
        if ($mDiagBtn) $mDiagBtn.classList.remove('loading');
        $diagModalBody.innerHTML = `
          <div style="text-align:center; padding:1.5rem 1rem;">
            <p style="color:#ef4444; font-weight:600; margin-bottom:0.5rem;">⚠️ API 진단 호출에 실패했습니다.</p>
            <p style="font-size:0.85rem; color:var(--text-muted);">${err.message || err}</p>
          </div>
        `;
      });
  }

  if ($diagBtn && $diagModal) {
    $diagBtn.addEventListener('click', openDiagModal);
    if ($mDiagBtn) $mDiagBtn.addEventListener('click', openDiagModal);
    if ($diagModalCloseBtn) $diagModalCloseBtn.addEventListener('click', closeDiagModal);
    $diagModal.addEventListener('click', function (e) {
      if (e.target === $diagModal) closeDiagModal();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && $diagModal.classList.contains('show')) closeDiagModal();
    });
  }

  /* ======== 시간대별 · 주간 예보 ======== */
  const $weeklyModal = document.getElementById('weekly-modal');
  const $weeklyModalTitle = document.getElementById('weekly-modal-title');
  const $weeklyModalCloseBtn = document.getElementById('weekly-modal-close-btn');
  const $weeklyModalBody = document.getElementById('weekly-modal-body');
  let weeklyLoc = '';   // 팝업에 열려 있는 지역

  // 보는 기기의 시간대와 상관없이 한국 시각 'YYYY-MM-DDTHH'
  function kstHour() {
    return new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 13);
  }

  function loadDetail() {
    return fetch(DETAIL_URL + '?t=' + Date.now(), { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        detailData = data;
        renderMobileHourly();
        renderWeeklyModal();
      })
      .catch(function (err) {
        console.error('상세예보 로드 실패:', err);
        renderWeeklyModal();
      });
  }

  function getDetail(name) {
    return (detailData && detailData.locations && detailData.locations[name]) || {};
  }

  // 지금 시각부터 24시간. 지난 시각은 갱신이 늦어져도 보이지 않게 뺀다
  function renderHourlyCells(name) {
    const now = kstHour();
    return (getDetail(name).hourly || []).filter(function (h) { return h.time >= now; }).slice(0, 24).map(function (h) {
      const hour = Number(h.time.slice(11, 13));
      const isNight = hour < 6 || hour >= 19;
      const emoji = (isNight && h.overview === '맑음') ? '🌙' : getWeatherEmoji(h.overview);
      const day = (hour === 0 && h.time.slice(0, 10) > now.slice(0, 10)) ? '내일 ' : '';
      return `<div class="hourly-cell${day ? ' new-day' : ''}" title="${escHtml(h.overview)}">
        <div class="hourly-time">${day}${hour}시</div>
        <div class="hourly-icon" role="img" aria-label="${escHtml(h.overview)}">${emoji}</div>
        <div class="hourly-temp">${h.temp}°</div>
        <div class="hourly-pop">${h.pop == null ? '-' : h.pop + '%'}</div>
      </div>`;
    }).join('');
  }

  function renderMobileHourly() {
    const $hourly = document.getElementById('m-hourly');
    if (!$hourly) return;
    const cells = renderHourlyCells(selectedMobileLoc);
    $hourly.style.display = cells ? '' : 'none';
    $hourly.innerHTML = `<div class="m-metric-head"><span class="m-metric-label">🕐 시간대별 날씨</span><span class="hourly-legend">기온 · 강수확률</span></div>
      <div class="m-hourly-strip">${cells}</div>`;
  }

  function openWeeklyModal(name) {
    if (!$weeklyModal || !name) return;
    weeklyLoc = name;
    // 모바일은 시간대별 날씨가 본 화면에 있어 팝업에는 주간예보만 보인다 (.modal-hourly 숨김)
    if ($weeklyModalTitle) $weeklyModalTitle.innerHTML = '📅 ' + escHtml(name) + ' <span class="modal-hourly">시간대별 · </span>주간예보';
    $weeklyModal.classList.add('show');
    $weeklyModal.removeAttribute('aria-hidden');
    document.body.style.overflow = 'hidden';
    if (detailData) renderWeeklyModal();
    else loadDetail();
  }

  function closeWeeklyModal() {
    if (!$weeklyModal) return;
    if (document.activeElement && $weeklyModal.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    weeklyLoc = '';
    $weeklyModal.classList.remove('show');
    $weeklyModal.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
  }

  function renderWeeklyModal() {
    if (!$weeklyModalBody || !weeklyLoc) return;
    const today = kstHour().slice(0, 10);
    const forecast = (getDetail(weeklyLoc).weekly || []).filter(function (d) { return d.date >= today; });
    if (!forecast.length) {
      $weeklyModalBody.innerHTML = '<p class="weekly-empty">⚠️ 예보를 불러오지 못했습니다. 잠시 후 다시 열어 주세요.</p>';
      return;
    }
    const dayLabels = ['오늘', '내일', '모레'];
    const dayLabel = function (date) {
      const diff = Math.round((Date.parse(date) - Date.parse(today)) / 86400000);
      return dayLabels[diff] || diff + '일 후';
    };
    const cells = renderHourlyCells(weeklyLoc);

    let html = (cells ? `<div class="modal-hourly"><h3 class="detail-heading">시간대별 날씨 <span class="hourly-legend">기온 · 강수확률</span></h3><div class="modal-hourly-grid">${cells}</div><h3 class="detail-heading">주간예보</h3></div>` : '') + `
      <div class="weekly-table-wrapper">
        <table class="weekly-table weekly-table-pivoted">
          <thead>
            <tr>
              <th class="weekly-th-cat">항목</th>
    `;

    forecast.forEach(function (item) {
      html += `<th>${item.date_display}</th>`;
    });

    html += `
            </tr>
          </thead>
          <tbody>
            <tr>
              <td class="weekly-td-cat">개황</td>
    `;
    // 자료가 없는 칸은 '-' 만 표시 (단위·아이콘 생략)
    const formatTemp = function (v) { return (v === '-' || v == null) ? '-' : escHtml(String(v)) + '℃'; };
    forecast.forEach(function (item) {
      if (!item.overview || item.overview === '-') {
        html += '<td>-</td>';
        return;
      }
      const emoji = getOverviewEmoji(item.overview);
      const text = escHtml(item.overview).replace(/\//g, '/<wbr>');
      html += `<td><div class="weekly-cell-overview">${emoji}<br><span>${text}</span></div></td>`;
    });
    html += `</tr>`;

    html += `
            <tr>
              <td class="weekly-td-cat">최저 기온</td>
    `;
    forecast.forEach(function (item) {
      html += `<td class="temp-cell"><span class="temp-min">${formatTemp(item.temperature.min)}</span></td>`;
    });
    html += `</tr>`;

    html += `
            <tr>
              <td class="weekly-td-cat">최고 기온</td>
    `;
    forecast.forEach(function (item) {
      html += `<td class="temp-cell"><span class="temp-max">${formatTemp(item.temperature.max)}</span></td>`;
    });
    html += `</tr>`;

    html += `
            <tr>
              <td class="weekly-td-cat">풍향 / 풍속</td>
    `;
    forecast.forEach(function (item) {
      const w = item.wind || {};
      if (!w.direction || w.direction === '-') {
        html += '<td>-</td>';
        return;
      }
      html += `<td><span class="wind-dir">${escHtml(w.direction)}</span><br><span class="wind-speed">${escHtml(w.speed)}</span></td>`;
    });

    html += `
            </tr>
          </tbody>
        </table>
      </div>
      <div class="weekly-mobile-list">
    `;

    forecast.forEach(function (item) {
      const hasOv = item.overview && item.overview !== '-';
      const emoji = hasOv ? getOverviewEmoji(item.overview) : '';
      const ovText = hasOv ? escHtml(item.overview) : '-';
      const w = item.wind || {};
      const windText = (w.direction && w.direction !== '-')
        ? escHtml(w.direction) + ' ' + escHtml(w.speed || '')
        : '바람 정보 없음';
      html += `
        <div class="weekly-mobile-day-card${item.date === today ? ' today' : ''}">
          <div class="weekly-mobile-date-col">
            <div class="weekly-mobile-date">${escHtml(item.date_display || '')}</div>
            <div class="weekly-mobile-label">${escHtml(dayLabel(item.date))}</div>
          </div>
          <div class="weekly-mobile-ov-col">
            ${emoji ? `<span>${emoji}</span>` : ''}
            <span>${ovText}</span>
          </div>
          <div class="weekly-mobile-right-col">
            <div class="weekly-mobile-temps">
              <span class="m-temp-min">${formatTemp(item.temperature && item.temperature.min)}</span>
              <span class="m-temp-slash">/</span>
              <span class="m-temp-max">${formatTemp(item.temperature && item.temperature.max)}</span>
            </div>
            <div class="weekly-mobile-wind">${windText}</div>
          </div>
        </div>
      `;
    });

    html += `
      </div>
    `;
    $weeklyModalBody.innerHTML = html;
  }

  function getOverviewEmoji(overview) {
    if (!overview) return '🌤️';
    if (overview.includes('비')) return '☔';
    if (overview.includes('눈')) return '❄️';
    if (overview.includes('소나기')) return '🌦️';
    if (overview.includes('맑')) return '☀️';
    if (overview.includes('구름')) return '⛅';
    if (overview.includes('흐림')) return '☁️';
    return '🌤️';
  }

  if ($weeklyModal) {
    if ($tfoot) {
      $tfoot.addEventListener('click', function (e) {
        const btn = e.target.closest('[data-weekly-loc]');
        if (btn) openWeeklyModal(btn.getAttribute('data-weekly-loc'));
      });
    }
    if ($weeklyModalCloseBtn) $weeklyModalCloseBtn.addEventListener('click', closeWeeklyModal);
    $weeklyModal.addEventListener('click', function (e) {
      if (e.target === $weeklyModal) closeWeeklyModal();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && $weeklyModal.classList.contains('show')) closeWeeklyModal();
    });
  }

  /* ======== 초기화 ======== */
  initTheme();
  initViewMode();
  if ($btn) $btn.addEventListener('click', handleRefresh);
  if ($mRefreshBtn) $mRefreshBtn.addEventListener('click', handleRefresh);
  loadData(function () {
    // 새로고침(F5) 시 3분 이내 요청 이력이 있다면 갱신 중 상태 및 폴링 감지 자동 복원
    const savedRefreshTime = localStorage.getItem('weather_refresh_started_at');
    if (savedRefreshTime) {
      const startedAt = Number(savedRefreshTime);
      const alreadyUpdated = lastUpdatedAtTimestamp >= startedAt; // 페이지를 닫은 사이 갱신 완료
      if (Date.now() - startedAt < POLL_TIMEOUT_MS && !alreadyUpdated) {
        startPolling(startedAt);
      } else {
        localStorage.removeItem('weather_refresh_started_at');
      }
    }
  });

  setInterval(function () {
    if (!isPolling) loadData();
  }, AUTO_RELOAD_MS);

  // 1초마다 버튼 쿨타임 및 진행 상태 갱신
  setInterval(updateButtonState, 1000);
  setInterval(updateTimeBadge, 60 * 1000);

  /* ======== API 상태 경고 배지 클릭 → 상세 안내 팝업 ======== */
  function openApiStatusModal() {
    if (!currentApiStatus) return;
    const msg = currentApiStatus.message || '공공데이터포털 API 수집 중 일부 오류가 발생했습니다.';
    const failed = currentApiStatus.failed_services || [];
    const failedListHtml = failed.length > 0
      ? '<ul style="margin-top:0.4rem;padding-left:1.2rem;color:var(--text-primary);font-size:0.88rem;">' + failed.map(function(s) { return '<li style="margin-bottom:0.2rem;">' + escHtml(s) + '</li>'; }).join('') + '</ul>'
      : '<p style="font-size:0.88rem;color:var(--text-secondary);">일부 외부 기상 API 수집 응답 지연</p>';

    const popupHtml = '<div class="alert-popup-content">'
      + '<h3>⚠️ 공공데이터포털 API 상태 안내</h3>'
      + '<div class="alert-criteria-item active">'
      + '<strong class="alert-warn-label">' + escHtml(currentApiStatus.code || 'WARNING') + '</strong>'
      + '<p style="margin-top:0.5rem;font-size:0.92rem;line-height:1.5;">' + escHtml(msg) + '</p>'
      + '</div>'
      + '<div style="margin-top:1rem;background:rgba(0,0,0,0.03);padding:0.8rem;border-radius:8px;">'
      + '<h4 style="font-size:0.86rem;color:var(--text-secondary);margin-bottom:0.3rem;">🚨 응답 지연/오류 서비스:</h4>'
      + failedListHtml
      + '</div>'
      + '<p style="margin-top:1rem;font-size:0.8rem;color:var(--text-dim);line-height:1.4;">'
      + (currentApiStatus.code === 'ERROR'
          ? '💡 대시보드는 이전에 성공적으로 수집된 최신 관측 데이터를 안전하게 지속 표출하고 있습니다. 공공데이터포털 서버가 정상화되면 다음 주기에 자동으로 최신화됩니다.'
          : '💡 해당 항목만 수집이 지연되었으며, 나머지 관측 데이터는 이번 주기에 정상 수집되었습니다. 다음 주기에 자동으로 재시도됩니다.')
      + '</p>'
      + '</div>';

    $modalBody.innerHTML = popupHtml;
    const titleEl = document.getElementById('modal-title-text');
    if (titleEl) titleEl.textContent = '⚠️ 공공데이터포털 API 상태 안내';
    readmeLoaded = false;
    openModal(true);
  }

  function openObsNoteModal() {
    const grid = getGridObs(latestWeatherData);
    if (!grid.names.length) return;
    const boxStyle = 'margin-top:1rem;background:rgba(0,0,0,0.03);padding:0.8rem;border-radius:8px;font-size:0.88rem;line-height:1.7;';
    $modalBody.innerHTML = '<div class="alert-popup-content">'
      + '<div class="alert-criteria-item active">'
      + '<p style="font-size:0.92rem;line-height:1.6;">관측소에서 직접 잰 값을 받지 못해, 기상청이 5km 격자 단위로 계산한 '
      + escHtml(grid.hour) + '값으로 대신 표시하고 있습니다. 실제와 조금 다를 수 있습니다.</p>'
      + '</div>'
      + '<div style="' + boxStyle + '">'
      + (grid.isAll ? '' : '<strong>해당 지역</strong><br>' + escHtml(grid.names.join(', ')) + '<br>')
      + '<strong>대신 표시한 항목</strong><br>현재 기온, 체감온도, 풍향/풍속, 누적 강수량<br>'
      + '<strong>영향 없는 항목</strong><br>개황, 예상 강수량, 미세먼지, 특보, 주간예보'
      + '</div>'
      + '<p style="margin-top:1rem;font-size:0.8rem;color:var(--text-dim);line-height:1.4;">💡 다음 수집 때 자동으로 관측소 값을 다시 요청합니다.</p>'
      + '</div>';
    const titleEl = document.getElementById('modal-title-text');
    if (titleEl) titleEl.textContent = 'ℹ️ 현재 기온·바람 값 안내';
    readmeLoaded = false;
    openModal(true);
  }

  /* ======== 특보 확인 실패 안내 팝업 ======== */
  document.addEventListener('click', function (e) {
    const issue = e.target.closest('.alert-check-btn') && getAlertIssue();
    if (!issue) return;
    const what = issue.weather ? '기상청에서 기상특보를' : '에어코리아에서 미세먼지 경보를';
    $modalBody.innerHTML = '<div class="alert-popup-content">'
      + '<div class="alert-criteria-item active">'
      + '<p style="font-size:0.92rem;line-height:1.6;">이번 수집에서 ' + what + ' 받아오지 못했습니다.'
      + (issue.when ? ' 마지막으로 확인한 시각은 ' + escHtml(issue.when) + '입니다.' : '') + '</p>'
      + '</div>'
      + '<p style="margin-top:1rem;font-size:0.88rem;line-height:1.7;">점선으로 표시된 것은 그때 확인한 내용이며, 그사이 해제되거나 새로 발표됐을 수 있습니다.'
      + (issue.weather ? '' : ' 한파·강풍 같은 기상특보는 정상으로 확인했습니다.') + '</p>'
      + '<p style="margin-top:1rem;font-size:0.8rem;color:var(--text-dim);line-height:1.4;">💡 다음 수집 때 자동으로 다시 확인합니다.</p>'
      + '</div>';
    const titleEl = document.getElementById('modal-title-text');
    if (titleEl) titleEl.textContent = '⚠️ 특보 확인 안내';
    readmeLoaded = false;
    openModal(true);
  });

  $obsNotes.forEach(function (el) { el.addEventListener('click', openObsNoteModal); });
  if ($apiBadge) $apiBadge.addEventListener('click', openApiStatusModal);
  if ($mApiBadge) $mApiBadge.addEventListener('click', openApiStatusModal);

  /* ======== 기상특보 태그 클릭 → 기준 팝업 ======== */
  document.addEventListener('click', function (e) {
    const tag = e.target.closest('.alert-tag-clickable');
    if (!tag) return;

    const alertText = tag.getAttribute('data-alert') || '';
    const checkedTime = tag.getAttribute('data-checked');
    let matchedType = '';
    let matchedLevel = '';

    Object.keys(ALERT_CRITERIA).forEach(function (type) {
      if (alertText.includes(type)) {
        matchedType = type;
        if (alertText.includes('경보')) matchedLevel = '경보';
        else if (alertText.includes('주의보')) matchedLevel = '주의보';
      }
    });

    let popupHtml = '';
    if (matchedType && ALERT_CRITERIA[matchedType]) {
      const criteria = ALERT_CRITERIA[matchedType];
      popupHtml = '<div class="alert-popup-content">';
      Object.keys(criteria).forEach(function (levelKey) {
        const text = criteria[levelKey];
        let labelClass = 'alert-info-label';
        if (levelKey === '주의보') labelClass = 'alert-warn-label';
        else if (levelKey === '경보') labelClass = 'alert-danger-label';

        const isActive = matchedLevel ? (matchedLevel === levelKey) : true;
        popupHtml += '<div class="alert-criteria-item' + (isActive ? ' active' : '') + '">';
        popupHtml += '<strong class="' + labelClass + '">' + escHtml(levelKey) + '</strong>';
        popupHtml += '<p>' + escHtml(text) + '</p>';
        popupHtml += '</div>';
      });
      popupHtml += '</div>';
    } else {
      popupHtml = '<div class="alert-popup-content"><div class="alert-criteria-item active"><strong class="alert-warn-label">발표 현황</strong><p>' + escHtml(alertText) + (checkedTime ? '' : ' 발효 중입니다.') + '</p></div></div>';
    }
    if (checkedTime) {
      popupHtml += '<p class="kept-note">' + escHtml(checkedTime) + '에 확인한 내용입니다. 지금은 확인하지 못해 해제됐을 수 있습니다.</p>';
    }

    $modalBody.innerHTML = popupHtml;
    const titleEl = document.getElementById('modal-title-text');
    if (titleEl) titleEl.textContent = '⚠️ ' + alertText + ' 발표 기준';
    readmeLoaded = false;
    openModal(true);
  });

  /* ======== 미세먼지 인포 아이콘 클릭 → 기준 팝업 ======== */
  document.addEventListener('click', function (e) {
    if (!e.target.closest('.dust-info-icon')) return;

    const dustHtml = '<div class="alert-popup-content">'
      + '<h3>ℹ️ 미세먼지 등급 기준</h3>'
      + '<table class="dust-criteria-table">'
      + '<thead><tr><th>등급</th><th>미세먼지 (PM10)</th><th>초미세먼지 (PM2.5)</th></tr></thead>'
      + '<tbody>'
      + '<tr class="dust-good"><td>좋음</td><td>0 ~ 30 ㎍/㎥</td><td>0 ~ 15 ㎍/㎥</td></tr>'
      + '<tr class="dust-normal"><td>보통</td><td>31 ~ 80 ㎍/㎥</td><td>16 ~ 35 ㎍/㎥</td></tr>'
      + '<tr class="dust-bad"><td>나쁨</td><td>81 ~ 150 ㎍/㎥</td><td>36 ~ 75 ㎍/㎥</td></tr>'
      + '<tr class="dust-very-bad"><td>매우나쁨</td><td>151 ㎍/㎥ 이상</td><td>76 ㎍/㎥ 이상</td></tr>'
      + '</tbody></table>'
      + '<p style="margin-top:0.8rem;font-size:0.78rem;color:var(--text-dim)">출처: 환경부 에어코리아</p>'
      + '</div>';

    $modalBody.innerHTML = dustHtml;
    document.getElementById('modal-title-text').textContent = 'ℹ️ 미세먼지 등급 기준';
    readmeLoaded = false;
    openModal(true);
  });

  /* ======== 체감온도 인포 아이콘 클릭 → 산출 방식 팝업 ======== */
  document.addEventListener('click', function (e) {
    if (!e.target.closest('.temp-info-icon')) return;

    const tempHtml = '<div class="alert-popup-content">'
      + '<h3>🌡️ 기상청 체감온도 산출 및 안내</h3>'
      + '<div class="temp-info-box">'
      + '<p>본 대시보드는 <strong>대한민국 기상청(KMA) 공식 체감온도 산출식</strong>을 적용하여 실시간 기온, 습도, 풍속 데이터를 바탕으로 체감온도를 자동 계산합니다.</p>'
      + '<hr style="border:none;border-top:1px solid var(--border);margin:0.8rem 0;">'
      + '<h4>☀️ 여름철 (5월~9월 또는 기온 ≥ 20℃)</h4>'
      + '<p style="margin-bottom:0.6rem;">기온과 <strong>상대습도</strong>(Stull 습구온도 T<sub>w</sub> 추정식)를 결합한 기상청 습도 체감온도 공식을 적용합니다.<br>'
      + '<span style="font-size:0.8rem;color:var(--text-secondary);display:inline-block;margin-top:0.2rem;">※ 습도가 높으면 실제 기온(28~29℃)이 낮더라도 체감온도는 33℃/35℃ 이상으로 급상승하여 폭염특보 발효 기준이 됩니다.</span></p>'
      + '<h4>❄️ 겨울철 (10월~4월 또는 기온 ≤ 10℃ & 풍속 ≥ 1.3m/s)</h4>'
      + '<p style="margin-bottom:0.6rem;">기온과 <strong>풍속</strong>(바람)을 반영한 WMO/JAG/TI 바람 체감온도 공식을 적용합니다.</p>'
      + '<h4>🍃 온화한 기온대 (10℃ ~ 20℃)</h4>'
      + '<p>체감온도가 기온과 거의 유사하여 기온 수치를 그대로 표출합니다.</p>'
      + '<p style="margin-top:0.8rem;font-size:0.82rem;color:var(--accent);background:rgba(37,99,235,0.08);padding:0.6rem 0.8rem;border-radius:8px;border:1px solid rgba(37,99,235,0.2);">'
      + '💡 <strong>[현재체감 vs 폭염특보 참고]</strong><br>'
      + '표의 <strong>"현재체감"</strong>은 지금 이 순간의 실시간 관측 체감온도이며, <strong>폭염특보</strong>는 오늘 낮 최고 예상 <strong>"일 최고 체감온도(33℃/35℃ 이상)"</strong>를 기준으로 하루 동안 발효·유지됩니다.'
      + '</p>'
      + '</div>'
      + '</div>';

    $modalBody.innerHTML = tempHtml;
    document.getElementById('modal-title-text').textContent = '🌡️ 체감온도 산출 및 안내';
    readmeLoaded = false;
    openModal(true);
  });
})();
