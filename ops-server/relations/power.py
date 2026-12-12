"""Join PSE group/port indexes to verified physical port naming schemes only."""
from datetime import datetime

from metric_math import counter_delta, uptime_continuous


def number(n, high=65535):
    return n if type(n) in (float,int) and 0<=n<=high else None


def watts(mw):
    return mw/1000 if number(mw,150000) is not None else None


def table(d, key):
    return {r['index']:r['values'] for r in d.get('tables',{}).get(key,{}).get('rows',[])}


def normalize(d, previous):
    standard=table(d,'pethPsePortEntry')
    hp=table(d,'hpicfPoePethPsePortEntry')
    h3c=table(d,'hh3cPsePortEntry')
    main=table(d,'pethMainPseEntry')
    ext=table(d,'hpicfPseFeaturesEntry')
    if not (standard or hp or h3c or main or ext):
        return
    groups={}
    # Budget walks may end early even when the port table is complete.
    indexes={}
    for k in standard.keys() | hp.keys() | h3c.keys():
        group,_,num=k.partition('.')
        if group.isdigit() and num.isdigit():
            indexes[k]=(group,num)
    port_groups={group for group,_ in indexes.values()}
    for k in sorted(main.keys() | ext.keys() | port_groups):
        v=main.get(k,{})
        reported=number(ext.get(k,{}).get('hpicfPseAvailablePower'))
        nominal=number(v.get('pethMainPsePower')) or None
        budget=reported if reported is not None else nominal
        load=number(v.get('pethMainPseConsumptionPower'))
        allocated=number(ext.get(k,{}).get('hpicfPseUsedPower'))
        threshold=number(v.get('pethMainPseUsageThreshold'),100) or None
        groups[k]=dict(id=k,capacity=budget,reportedCapacity=reported,nominalCapacity=nominal,
                       watts=load,allocated=allocated,threshold=threshold,
                       state=v.get('pethMainPseOperStatus'))
    ports=[]
    previous=previous or {}
    at=d['tables'].get('pethPsePortEntry',{}).get('at') or d['seenAt']
    last=previous.get('power',{}).get('at')
    elapsed=(datetime.fromisoformat(at)-datetime.fromisoformat(last)).total_seconds() if last else None
    old={p['id']:p for p in previous.get('power',{}).get('ports',[])}
    stable=(not previous.get('retained') and previous.get('seriesKey')==d['seriesKey']
            and uptime_continuous(previous,d,elapsed))
    byname={p['name']:p for p in d['interfaces']['rows'] if p.get('type')==6}
    for k,(group,num) in sorted(indexes.items()):
        model=(d.get('model') or '').upper()
        if '2930' in model and group=='1':
            port=byname.get(num)
        elif 'S5110' in model:
            port=byname.get('GigabitEthernet'+group+'/0/'+num)
        else:
            port=None
        p=port or {}
        values=standard.get(k,{})
        vendor=hp.get(k,{})
        comware=h3c.get(k,{})
        status=values.get('pethPsePortDetectionStatus')
        hp_state=vendor.get('hpicfPoePethPsePortOperStatus')
        mw=vendor.get('hpicfPoePethPsePortActualPower',comware.get('hh3cPsePortCurrentPower'))
        peak=vendor.get('hpicfPoePethPsePortPeakPower',comware.get('hh3cPsePortPeakPower'))
        key=p.get('seriesKey') or 'pse-'+k
        prior=old.get(k) if stable else None
        if prior and (prior.get('key')!=key or prior.get('discontinuity')!=p.get('discontinuity')):
            prior=None
        item=dict(id=k,group=group,key=key,index=p.get('index'),name=p.get('name') or 'PSE '+k,
                  link=p.get('oper'),dataAdmin=p.get('admin'),speed=p.get('speedMbps'),discontinuity=p.get('discontinuity'),
                  priority=values.get('pethPsePortPowerPriority'),admin=values.get('pethPsePortAdminEnable'),
                  state=status,hpState=hp_state,watts=watts(mw),peak=watts(peak),
                  limit=watts(comware.get('hh3cPsePortPowerLimit')) or None,
                  pdClass=values.get('pethPsePortPowerClassifications') if status==3 else None)
        for name, field in [('denied','PowerDenied'),('overload','OverLoad'),('short','Short')]:
            counter=name+'Total'
            item[counter]=number(values.get('pethPsePort'+field+'Counter'),2**32-1)
            item[name]=counter_delta(prior,item,counter,elapsed)[0]
        item['lost']=bool(prior and prior.get('state')==3 and status in (1,2,4,6) and elapsed and 1<=elapsed<=1800)
        ports.append(item)
    d['power']=dict(at=at,groups=list(groups.values()),ports=ports)


def samples(devices):
    for d in devices:
        if d.get('retained') or not d.get('seenAt'):
            continue
        power=d.get('power',{})
        at=int(datetime.fromisoformat(power.get('at') or d['seenAt']).timestamp())
        for p in power.get('ports',[]):
            yield 'power',d['seriesKey'],p['key'],at,[p[k] for k in ('watts','state','denied','overload','short','link')]
        for g in power.get('groups',[]):
            yield 'budget',d['seriesKey'],g['id'],at,[g[k] for k in ('watts','allocated','capacity','state')]
        interfaces={p.get('index'):p for p in d.get('interfaces',{}).get('rows',[])}
        for name,rx,tx,scale in [('hh3cTransceiverInfoEntry','hh3cTransceiverCurRXPower','hh3cTransceiverCurTXPower',100),
                                 ('hpicfXcvrInfoEntry','hpicfXcvrRxPower','hpicfXcvrTxPower',1000)]:
            tbl=d.get('tables',{}).get(name,{})
            for r in tbl.get('rows',[]):
                p=interfaces.get(r['index'])
                if not p:
                    continue
                def optical(key):
                    v=r['values'].get(key)
                    return v/scale if type(v) is int and abs(v)<150*scale and key not in r.get('unusable',{}) else None
                when=int(datetime.fromisoformat(tbl.get('at') or d['seenAt']).timestamp())
                yield 'light',d['seriesKey'],p['seriesKey'],when,[optical(rx),optical(tx),p.get('oper')]
