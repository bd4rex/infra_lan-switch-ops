"""Optional LAN-only identity index for the explicitly enabled terminal lookup UI."""
import ipaddress
import re


def build_index(lookup, generated_at):
    rows = []
    for key, record in lookup.items():
        if not re.fullmatch(r'N-[a-f0-9]{20}', key):
            continue
        hardware = re.sub(r'[:.\-]', '', str(record.get('mac', ''))).lower()
        if not re.fullmatch(r'[a-f0-9]{12}', hardware):
            continue
        ips = []
        for raw in record.get('ips', []):
            try:
                address = ipaddress.ip_address(raw)
                if not address.is_multicast and not address.is_unspecified:
                    ips.append(str(address))
            except ValueError:
                continue
        evidence=[{k:item.get(k) for k in ('ip','kind','at','source','seed','verified','timeSource','tableAt')}
                  for item in record.get('claims',[]) if item.get('ip') in ips]
        rows.append(dict(claims=evidence,id=key, mac=':'.join(hardware[i:i+2] for i in range(0,12,2)), ips=sorted(set(ips)), vlan=record.get('vlan')))
    return dict(schema=1, generatedAt=generated_at, records=rows)
