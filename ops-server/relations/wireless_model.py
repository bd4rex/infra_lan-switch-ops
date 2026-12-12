"""Normalize supported controller tables while preserving field source and original table quality."""
from datetime import datetime
import re
from metric_math import counter_delta, uptime_continuous


def mac(value):
    s = re.sub(r'[^a-fA-F0-9]', '', str(value or ''))
    return ':'.join(s[i:i+2] for i in range(0, 12, 2)).lower() if len(s) == 12 else None


def bind_ap(mapping, key, ap_id):
    # A BSSID or decoded AP identifier seen on two APs is not a usable binding.
    if key:
        mapping[key] = ap_id if mapping.get(key, ap_id) == ap_id else None


def identity(index):
    parts = [int(x) for x in str(index).split('.') if x]
    if len(parts) == 6 and all(0 <= v < 256 for v in parts):
        return ':'.join('%02x' % v for v in parts)
    if parts and parts[0] <= len(parts)-1:
        try:
            text = bytes(parts[1:1+parts[0]]).decode('ascii')
            if text.isprintable():
                return text
        except (ValueError, UnicodeDecodeError):
            pass
    return str(index)


def index_prefix(index):
    parts = str(index).split('.')
    if len(parts) >= 6 and all(0 <= int(v) < 256 for v in parts[:6]):
        return '.'.join(parts[:6])
    return '.'.join(parts[:int(parts[0])+1]) if parts else ''


def normalize_wireless(device, previous=None):
    tables = device.get('tables', {})
    result = {k: device.get(k) for k in ('id', 'name', 'address', 'model', 'kind', 'status', 'seenAt', 'attemptedAt', 'uptime', 'uptimeAt', 'retained')}
    result.update(aps=[], radios=[], stations=[], coverage=[],seriesKey=device.get('seriesKey'))
    if previous and (previous.get('id')!=device.get('id') or previous.get('seriesKey')!=device.get('seriesKey')):
        previous=None
    if device.get('retained') and previous:
        result.update(aps=[dict(a, retained=True, online=None) for a in previous.get('aps', [])], radios=previous.get('radios', []), stations=[dict(s, retained=True, associated=None) for s in previous.get('stations', [])], coverage=previous.get('coverage', []))
        return result
    def rows(name):
        return tables.get(name, {}).get('rows', [])
    def val(row):
        return row['values']
    aps, radios, stations = {}, {}, {}
    aruba = device['kind'] == 'aruba-ac'
    if aruba:
        ap_table = 'wlsxWlanAPEntry'
        for row in rows(ap_table):
            v = val(row); key = row['index']; state = tables[ap_table]['fields'].get('wlanAPStatus', {}).get('enums', {}).get(str(v.get('wlanAPStatus')), '')
            aps[key] = dict(id=key, name=v.get('wlanAPName') or identity(key), mac=mac(v.get('wlanAPMacAddress')) or identity(key), ip=v.get('wlanAPIpAddress'), model=v.get('wlanAPModelName'), serial=v.get('wlanAPSerialNumber'), version=v.get('wlanAPSwVersion'), group=v.get('wlanAPGroupName'), location=v.get('wlanAPSysLocation'), uptime=v.get('wlanAPUpTime'), online=True if state.lower() == 'up' else False if state.lower() == 'down' else None, state=state or v.get('wlanAPStatus'), seenAt=tables[ap_table].get('at', device.get('seenAt')), clients=None, controller=device['name'])
        for row in rows('wlsxWlanRadioEntry'):
            v = val(row); key = row['index']; prefix = '.'.join(key.split('.')[:6])
            radios[key] = dict(id=key, apId=prefix, apName=aps.get(prefix, {}).get('name') or v.get('wlanAPRadioAPName'), channel=v.get('wlanAPRadioChannel'), powerDbm=v.get('wlanAPRadioTransmitPower10x') / 10 if isinstance(v.get('wlanAPRadioTransmitPower10x'), (int,float)) else None, utilization=v.get('wlanAPRadioUtilization'), clients=v.get('wlanAPRadioNumAssociatedClients'), controller=device['name'])
        bssid_map = {}
        for row in rows('wlsxWlanAPBssidEntry'):
            v = val(row); key=row['index']; bssid=mac(v.get('wlanAPBSSID')) or identity('.'.join(key.split('.')[-6:]))
            bind_ap(bssid_map,bssid,'.'.join(key.split('.')[:6]))
        for row in rows('wlsxWlanAPRadioStatsEntry'):
            if row['index'] in radios:
                v=val(row);radios[row['index']].update(rxBytes=v.get('wlanAPRadioRxBytes'),txBytes=v.get('wlanAPRadioTxBytes'),errors=v.get('wlanAPRadioTxErrorPkts'),drops=v.get('wlanAPRadioTxDroppedPkts'),associationRequests=v.get('wlanApRadioAssocReqCount'),associationSuccess=v.get('wlanApRadioAssocReqSuccCount'))
        for row in rows('wlsxWlanStationEntry'):
            v=val(row);key=row['index'];bssid=mac(v.get('wlanStaApBssid'));ap_id=bssid_map.get(bssid)
            stations[key]=dict(id=key,mac=mac(v.get('wlanStaPhyAddress')) or identity(key),apId=ap_id,apName=aps.get(ap_id,{}).get('name'),bssid=bssid,ssid=v.get('wlanStaAccessPointESSID'),vlan=v.get('wlanStaVlanId'),channel=v.get('wlanStaChannel'),snr=v.get('wlanStaRSSI'),snrSource='wlanStaRSSI (MIB describes SNR)',txRateRaw=v.get('wlanStaTransmitRate'),uptime=v.get('wlanStaUpTime'),associated=v.get('wlanStaIsAssociated')==1,seenAt=tables['wlsxWlanStationEntry'].get('at',device.get('seenAt')),controller=device['name'])
        # The user table is indexed by station MAC in supported ArubaOS versions.
        for table in tables.values():
            if table.get('module') != 'WLSX-USER-MIB':continue
            for row in table['rows']:
                parts=row['index'].split('.')
                key='.'.join(parts[:6])
                if key in stations and len(parts)==10:
                    ip='.'.join(parts[6:])
                    if ip!='0.0.0.0':stations[key]['ip']=ip
        for row in rows('wlsxWlanStationStatsEntry'):
            if row['index'] in stations:
                v=val(row);stations[row['index']].update(rxBytes=v.get('wlanStaRxBytes64'),txBytes=v.get('wlanStaTxBytes64'),retryRate=v.get('wlanStaFrameRetryRate'))
    else:
        ap_table='hh3cDot11APObjectStatusEntry'
        for row in rows(ap_table):
            v=val(row);key=row['index'];status=v.get('hh3cDot11APOperationStatus')
            aps[key]=dict(id=key,name=v.get('hh3cDot11APTemplateNameOfAP') or identity(key),mac=mac(v.get('hh3cDot11APMacAddress')),ip=v.get('hh3cDot11APIPAddress'),online=status==5 if isinstance(status,int) else None,state=tables[ap_table]['fields']['hh3cDot11APOperationStatus'].get('enums',{}).get(str(status),status),cpu=v.get('hh3cDot11APCpuUsage'),seenAt=tables[ap_table].get('at',device.get('seenAt')),clients=None,controller=device['name'])
        for table_name in ['hh3cDot11APObjectEntry','hh3cDot11APSysInfoByAPIDEntry']:
            for row in rows(table_name):
                key=row['index'];v=val(row);ap=aps.setdefault(key,dict(id=key,name=identity(key),online=None,controller=device['name'],seenAt=device.get('seenAt')))
                for field,symbol in [('name','hh3cDot11CurrAPName'),('ip','hh3cDot11CurrAPIPAddress'),('model','hh3cDot11CurrAPModelName'),('version','hh3cDot11CurrAPSoftwareVersion'),('clients','hh3cDot11CurrAPStationAssocCount'),('uptime','hh3cDot11APSysUpTime2'),('temperature','hh3cDot11APTemperature2')]:
                    if symbol in v:ap[field]=v[symbol]
        # H3C AP IDs are variable-length octet-string indexes, followed by radio id.
        for row in rows('hh3cDot11APRadioEntry'):
            v=val(row);key=row['index'];parts=key.split('.');prefix='.'.join(parts[:-1])
            radios[key]=dict(id=key,apId=prefix,apName=aps.get(prefix,{}).get('name') or identity(prefix),channel=v.get('hh3cDot11Channel'),powerRaw=v.get('hh3cDot11TxPowerLevel2'),utilization=v.get('hh3cDot11AirPrimChnlBusy'),state=v.get('hh3cDot11OperStatus'),controller=device['name'])
        for name in ['hh3cDot11APRxStatisEntry','hh3cDot11APTxStatisEntry']:
            for row in rows(name):
                if row['index'] not in radios:continue
                v=val(row);radio=radios[row['index']]
                for field,symbol in [('rxBytes','hh3cDot11RxFrameBytes'),('txBytes','hh3cDot11TxFrameBytes'),('retries','hh3cDot11RetryCnt'),('errors','hh3cDot11RxFcsErrCnt'),('snr','hh3cDot11RadioRxAverSnr')]:
                    if symbol in v:radio[field]=v[symbol]
        ap_ids={}
        for k in aps:
            bind_ap(ap_ids,identity(k),k)
        relation={r['index']:val(r) for r in rows('hh3cDot11StationAPRelationEntry')}
        for row in rows('hh3cDot11StationAssociateEntry'):
            v=val(row);key=row['index'];rel=relation.get(key,{});ap_id=ap_ids.get(rel.get('hh3cDot11CurrAPID'))
            stations[key]=dict(id=key,mac=mac(v.get('hh3cDot11StationMAC')) or identity(key),ip=v.get('hh3cDot11StationIPAddress'),apId=ap_id,apName=aps.get(ap_id,{}).get('name') or rel.get('hh3cDot11CurrAPID'),radio=rel.get('hh3cDot11CurrRadioID'),ssid=v.get('hh3cDot11StationSSIDName'),vlan=v.get('hh3cDot11StationVlanId'),channel=v.get('hh3cDot11StationChannel'),snr=v.get('hh3cDot11StationRxSNR'),rssi=v.get('hh3cDot11StationRSSI'),noise=v.get('hh3cDot11StationRxNoise'),txRateRaw=v.get('hh3cDot11StationTxRate'),rxRateRaw=v.get('hh3cDot11StationRxRate'),uptime=v.get('hh3cDot11StationUpTimeTicks'),vendor=v.get('hh3cDot11StationVendorName'),associated=True,seenAt=tables['hh3cDot11StationAssociateEntry'].get('at',device.get('seenAt')),controller=device['name'])
        for row in rows('hh3cDot11StationStatisEntry'):
            if row['index'] in stations:
                v=val(row);stations[row['index']].update(rxBytes=v.get('hh3cDot11StationRxFrameBytes'),txBytes=v.get('hh3cDot11StationTxFrameBytes'),rxRetries=v.get('hh3cDot11StationRxRetryPkts'),txRetries=v.get('hh3cDot11StationTxRetryPkts'))
    # A 32-bit radio counter can silently wrap even when its new value is larger.
    # Keep those raw fields in telemetry, but never feed them to the rate calculator.
    radio_table='wlsxWlanRadioEntry' if aruba else 'hh3cDot11APRadioEntry'
    for side in ('Rx','Tx'):
        table='wlsxWlanAPRadioStatsEntry' if aruba else 'hh3cDot11Radio'+side+'Statis64Entry'
        key='wlanAPRadio'+side+'Bytes' if aruba else 'hh3cDot11'+side+'64FrameBytes'
        samples={r['index']:val(r).get(key) for r in rows(table)}
        for ident,radio in radios.items():
            prefix=side.lower()
            radio[prefix+'Bytes']=samples.get(ident)
            radio[prefix+'At']=tables.get(table,{}).get('at')
            radio[prefix+'Counter']=key if samples.get(ident) is not None else None
            if radio.get('utilization')==255:
                radio['utilization']=None
    old_aps={a['id']:a for a in (previous or {}).get('aps',[])}
    # No previous traffic, restart, missing field, or counter rollback -> no rate.
    old_radios={r['id']:r for r in (previous or {}).get('radios',[])}

    uptime_table = ap_table if aruba else 'hh3cDot11APSysInfoByAPIDEntry'
    for ap in aps.values():
        if ap.get('uptime') is not None:
            ap['uptimeAt'] = tables.get(uptime_table,{}).get('at')
    for radio in radios.values():
        old=old_radios.get(radio['id'])
        for field,dest in [('rxBytes','rxBps'),('txBytes','txBps')]:
            prefix=field[:2]
            ap=aps.get(radio['apId'],{})
            before=old_aps.get(radio['apId'],{})
            valid=old and not (previous or {}).get('retained') and radio.get(prefix+'Counter') and old.get(prefix+'Counter')==radio[prefix+'Counter']
            a=(old or {}).get(prefix+'At')
            b=radio.get(prefix+'At')
            seconds=(datetime.fromisoformat(b)-datetime.fromisoformat(a)).total_seconds() if a and b else None
            reset=(ap.get('online') is not True or before.get('online') is not True or
                   not uptime_continuous(before,ap,seconds) or
                   not uptime_continuous(previous or {},device,seconds))
            delta,reason=counter_delta(old if valid else None,radio,field,seconds,reset)
            radio[dest]=round(delta*8/seconds,2) if delta is not None else None
            radio[prefix+'Reason']=reason if radio[prefix+'Counter'] else '缺少同口径 64 位计数'
    radio_complete = tables.get(radio_table,{}).get('status') == 'complete'
    for ap in aps.values():
        rs=[r for r in radios.values() if r.get('apId')==ap['id']]
        if (radio_complete and ap.get('clients') is None and rs and
                all(type(r.get('clients')) is int and r['clients'] >= 0 for r in rs)):
            ap['clients']=sum(r['clients'] for r in rs)
        prior={r['id'] for r in old_radios.values() if r.get('apId')==ap['id']}
        same=prior=={r['id'] for r in rs} and radio_complete
        for field in ['rxBps','txBps']:
            ap[field]=round(sum(r[field] for r in rs),2) if same and rs and all(isinstance(r.get(field),(float,int)) for r in rs) else None
    complete=tables.get(ap_table,{}).get('status')=='complete'
    for old in (previous or {}).get('aps',[]):
        if old['id'] not in aps:
            aps[old['id']]=dict(old,retained=True,online=False if complete else None,state='本轮未见' if complete else '本轮缺测',clients=None,rxBps=None,txBps=None)
    result.update(aps=list(aps.values()),radios=list(radios.values()),stations=list(stations.values()),coverage=[{'table':k,'status':t['status'],'rows':len(t['rows']),'at':t.get('at'),'fields':t.get('quality',{})} for k,t in tables.items() if t.get('module','').startswith(('WLSX-WLAN','WLSX-USER','HH3C-DOT11'))])
    return result
