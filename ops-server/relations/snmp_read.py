"""Small read-only SNMPv2c client for the collector's registered management endpoints."""
import secrets
import socket
import time


class ReadError(Exception):
    """A request did not produce a validated SNMP response."""


class AgentError(ReadError):
    def __init__(self, code, index):
        super().__init__("agent returned an SNMP status")
        self.code = code
        self.index = index


def tlv(tag, data):
    n = len(data)
    length = bytes([n]) if n < 128 else n.to_bytes((n.bit_length() + 7) // 8, "big")
    if n >= 128:
        length = bytes([128 + len(length)]) + length
    return bytes([tag]) + length + data


def integer(n):
    return tlv(2, n.to_bytes(max(1, (n.bit_length() + 8) // 8), "big"))


def oid_value(arcs):
    out = bytearray()
    for n in (arcs[0] * 40 + arcs[1], *arcs[2:]):
        v = [n & 127]
        n >>= 7
        while n:
            v.append(128 | (n & 127))
            n >>= 7
        out.extend(reversed(v))
    return tlv(6, bytes(out))


def elements(data):
    pos = 0
    while pos < len(data):
        if pos + 2 > len(data):
            raise ReadError("invalid BER header")
        tag, length = data[pos:pos+2]
        pos += 2
        if length & 128:
            n = length & 127
            if not 1 <= n <= 4 or pos + n > len(data):
                raise ReadError("invalid BER length")
            length = int.from_bytes(data[pos:pos+n], "big")
            pos += n
        end = pos + length
        if end > len(data):
            raise ReadError("short BER value")
        yield tag, data[pos:end]
        pos = end


def decode_oid(data):
    arcs, n = [], 0
    for byte in data:
        n = (n << 7) | (byte & 127)
        if not byte & 128:
            arcs.append(n)
            n = 0
    if not arcs or data[-1] & 128:
        raise ReadError("invalid OID")
    first = min(arcs[0] // 40, 2)
    return (first, arcs[0] - 40 * first, *arcs[1:])


def decode_value(tag, data):
    if tag == 4:
        return data
    if tag in (2, 65, 66, 67, 70):
        number = int.from_bytes(data, "big", signed=tag == 2)
        return number / 100.0 if tag == 67 else number
    if tag == 6:
        return ".".join(map(str, decode_oid(data)))
    if tag == 64 and len(data) == 4:
        return socket.inet_ntoa(data)
    return None


def tagged(item, tag):
    if item[0] != tag:
        raise ReadError("unexpected ASN.1 type")
    return item[1]


def response(packet, request_id, auth):
    try:
        message, = elements(packet)
        version, context, pdu = elements(tagged(message, 48))
        if tagged(version, 2) != b"\x01" or tagged(context, 4) != auth:
            raise ReadError("wrong response context")
        ident, status, index, bindings = elements(tagged(pdu, 162))
        if int.from_bytes(tagged(ident, 2), "big") != request_id:
            raise ReadError("wrong request ID")
        error = int.from_bytes(tagged(status, 2), "big")
        if error:
            raise AgentError(error, int.from_bytes(tagged(index, 2), "big"))
        result = []
        for var in elements(tagged(bindings, 48)):
            name, value = elements(tagged(var, 48))
            result.append((decode_oid(tagged(name, 6)), decode_value(*value)))
        return result
    except ValueError as exc:
        raise ReadError("unexpected SNMP message shape") from exc


def arcs(oid):
    return tuple(map(int, oid.strip(".").split("."))) if isinstance(oid, str) else tuple(oid)


class Reader:
    def __init__(self, address, credential, timeout=1.8, deadline=None):
        self.address = address
        self.auth = credential.encode()
        self.timeout = timeout
        self.deadline = deadline

    def request(self, names, operation="get", repetitions=20):
        if not self.auth:
            raise ReadError("read-only credential is not configured")
        timeout = self.timeout
        if self.deadline is not None:
            timeout = min(timeout, self.deadline - time.monotonic())
        if timeout <= 0:
            raise ReadError("source deadline")
        request_id = secrets.randbelow(1 << 30) + 1
        names = [arcs(n) for n in names]
        bindings = tlv(48, b"".join(tlv(48, oid_value(n) + tlv(5, b"")) for n in names))
        pdu = tlv({"get":160, "next":161, "bulk":165}[operation],
                  integer(request_id) + integer(0) + integer(repetitions if operation == "bulk" else 0) + bindings)
        packet = tlv(48, integer(1) + tlv(4, self.auth) + pdu)
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
                sock.settimeout(timeout)
                sock.connect((self.address, 161))
                sock.send(packet)
                result = response(sock.recv(65535), request_id, self.auth)
                local = sock.getsockname()[0]
        except OSError as exc:
            raise ReadError("no validated response") from exc
        if operation == "get" and [oid for oid, _ in result] != names:
            raise ReadError("variable bindings do not match")
        self.local_address = local
        return result

    def get(self, oid):
        return self.request([oid])[0][1]

    def column(self, root, limit=400, repetitions=25):
        """Return indexed values and a quality flag. Keep partial rows on failure."""
        root = arcs(root)
        cursor, rows, operation = root, {}, "bulk"
        while len(rows) < limit:
            try:
                batch = self.request([cursor], operation, repetitions)
            except ReadError:
                if operation == "bulk":
                    operation = "next"
                    continue
                return rows, "partial" if rows else "unavailable"
            if not batch:
                return rows, "partial" if rows else "unavailable"
            for oid, value in batch:
                if value is None or oid[:len(root)] != root:
                    return rows, "complete" if rows else "empty-or-unsupported"
                if oid <= cursor:
                    return rows, "partial" if rows else "unavailable"
                rows[oid[len(root):]] = value
                cursor = oid
                if len(rows) == limit:
                    return rows, "limited"
        return rows, "limited"


def text_value(value):
    return value.decode("utf-8", "replace") if isinstance(value, bytes) else value
