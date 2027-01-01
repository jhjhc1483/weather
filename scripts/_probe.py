import sys,os,json
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import fetch_weather as fw
from datetime import datetime,timedelta
now=datetime.now(fw.KST)
D=json.load(open('data/weather_detail.json'))
for n,(ta,land) in fw.MID_REGIONS.items():
    b,i=fw.fetch_mid_fcst('getMidTa',ta,now); b2,l=fw.fetch_mid_fcst('getMidLandFcst',land,now)
    print('MID',n,ta,i.get('regId'),b,[(k,i.get(f'taMin{k}'),i.get(f'taMax{k}')) for k in range(3,8)],land,[l.get(f'wf{k}Am') for k in range(3,7)])
    w=D['locations'][n]['weekly']; h=D['locations'][n]['hourly']
    print('  WEEK',[(d['date'][5:],d['overview'],d['temperature']['min'],d['temperature']['max']) for d in w])
    print('  HOUR',len(h),[(x['time'][8:],x['temp'],x['overview'],x['pop']) for x in h[:10]])
for y in (2027,2026):
    r=fw.safe_api_get('https://apis.data.go.kr/B552584/UlfptcaAlarmInqireSvc/getUlfptcaAlarmInfo',{'returnType':'json','year':str(y),'numOfRows':'1000','pageNo':'1'})
    it=((r or {}).get('response') or {}).get('body',{}).get('items') or []
    print('ALARM',y,None if r is None else len(it)); 
    for x in it[:3]: print('   ',x)
    print('   구역',sorted({(x.get('districtName'),x.get('moveName')) for x in it}, key=str))
    for x in it:
        if (x.get('dataDate') or '')>='2026-09-01': print('   9월이후',x.get('dataDate'),x.get('districtName'),x.get('moveName'),x.get('itemCode'),x.get('issueGbn'),x.get('issueDate'),x.get('issueTime'),x.get('clearDate'),x.get('clearTime'))
