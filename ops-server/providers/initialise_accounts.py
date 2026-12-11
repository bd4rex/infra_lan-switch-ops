"""Provision only dedicated dashboard accounts, retaining values in this host's private site folder."""

from pathlib import Path
import os, subprocess, json, tempfile

root = Path("/var/lib/ops-observers/site")


def put(name, v):
    p = root / name
    with tempfile.NamedTemporaryFile(mode="w", dir=root, delete=False) as f:
        tmp = Path(f.name)
        json.dump(v, f)
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)


def exc(cont, args, data="", user=None):
    p = subprocess.run(
        ["podman", "exec", "-i", *(["--user", user] if user else []), cont, *args],
        input=data,
        text=True,
        capture_output=True,
        timeout=60,
    )
    if p.returncode:
        raise RuntimeError(
            "account provisioning failed in " + cont + " (exit " + str(p.returncode) + ")"
        )
    return p.stdout


def net():
    if (root / "net-api.json").is_file():
        return
    body = r"""use App::Netdisco; use Dancer ':script'; use Dancer::Plugin::DBIC 'schema'; use Dancer::Plugin::Passphrase; use App::Netdisco::Util::Token 'random_token';
 use JSON::PP; local $/; my $x=decode_json(<STDIN>); my $rs=schema('netdisco')->resultset('User');
 my $admin=$rs->find({username=>'opsadmin'}); if (!$admin) { $rs->create({username=>'opsadmin',password=>passphrase($x->{admin})->generate,admin=>\'true',port_control=>\'false'}); }
 my $reader=$rs->find_or_create({username=>'evidence_reader'}); die 'reserved account is privileged' if $reader->admin or $reader->port_control; my $token=$reader->token || random_token(); $reader->update({admin=>\'false',port_control=>\'false',token=>$token,token_from=>time,token_no_expire=>\'true'});
 print encode_json({token=>$token});"""
    out = exc(
        "opsobs-nd-backend",
        [
            "env",
            "HOME=/home/netdisco",
            "NETDISCO_HOME=/home/netdisco",
            "/home/netdisco/bin/localenv",
            "perl",
            "-e",
            body,
        ],
        json.dumps({"admin": creds["ndadmin"]}),
        "netdisco",
    )
    tok = json.loads(out.strip().splitlines()[-1])["token"]
    assert len(tok) >= 32
    put("net-api.json", {"token": tok})
    print("Netdisco read API account and password-protected local administrator ready")


def libre():
    body = r"""require '/opt/librenms/vendor/autoload.php'; $app = require '/opt/librenms/bootstrap/app.php'; $app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
 $p=json_decode(stream_get_contents(STDIN),true,512,JSON_THROW_ON_ERROR);
 foreach ([['opsadmin','admin',$p['admin']],['evidence_reader','global-read',$p['reader']]] as [$name,$role,$password]) {
  if (!App\Models\User::where('username',$name)->exists()){
   $status=Illuminate\Support\Facades\Artisan::call('user:add',['username'=>$name,'--password'=>$password,'--role'=>[$role],'--email'=>$name.'@localhost.localdomain','--no-interaction'=>true]); if ($status!==0){fwrite(STDERR,'user creation returned '.$status);exit(8);}
  }
 }
 $r=App\Models\User::where('username','evidence_reader')->firstOrFail(); if(!$r->hasRole('global-read') || $r->hasRole('admin'))exit(9);
 if($r->tokens()->where('name','ops-evidence-read')->exists()) {exit(10);}
 $token=$r->createToken('ops-evidence-read')->plainTextToken; echo json_encode(['token'=>$token]);"""
    tokenfile = root / "libre-api.json"
    if tokenfile.exists():
        print("LibreNMS service token retained")
        return
    out = exc(
        "opsobs-ln-app",
        ["php", "-r", body],
        json.dumps({"admin": creds["lnadmin"], "reader": creds["lnreadpass"]}),
        "librenms",
    )
    t = json.loads(out.strip().splitlines()[-1])["token"]
    assert len(t) >= 32
    put("libre-api.json", dict(token=t))
    print("LibreNMS global-read API account and local administrator ready")


def finish():
    body = r"""$p="/opt/librenms/.env";$v=file_get_contents($p);$n=preg_replace("/^INSTALL=.*\r?\n?/m","",$v);if($n!==$v)file_put_contents($p,$n);"""
    exc("opsobs-ln-app", ["php", "-r", body], user="librenms")
    exc(
        "opsobs-ln-app",
        ["php", "/opt/librenms/artisan", "config:cache", "--no-interaction"],
        user="librenms",
    )
    access = root / "admin-access.txt"
    if not access.exists():
        with os.fdopen(
            os.open(access, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8"
        ) as f:
            f.write("Netdisco  http://127.0.0.1:15000/   opsadmin  " + creds["ndadmin"] + "\n")
            f.write("LibreNMS  http://127.0.0.1:18084/   opsadmin  " + creds["lnadmin"] + "\n")


if __name__ == "__main__":
    creds = json.loads((root / "credentials.json").read_text())
    net()
    libre()
    finish()
