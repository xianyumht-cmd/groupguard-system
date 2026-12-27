param([string]$SDK="$env:LOCALAPPDATA\Android\Sdk", [string]$CompatibilityJar)
$ErrorActionPreference="Stop"
function Invoke-Checked($program) {
  & $program @args
  if ($LASTEXITCODE -ne 0) {throw "$program failed"}
}
Push-Location $PSScriptRoot
try {
  $bt="$SDK\build-tools\35.0.0"
  $lib="$SDK\platforms\android-35\android.jar"
  $out=Join-Path $PSScriptRoot ("build\"+[guid]::NewGuid().ToString("N"))
  New-Item -Type Directory -Force "$out\classes","$out\test" | Out-Null
  Invoke-Checked javac -encoding UTF-8 -d "$out\test" src/Parser.java ParserTest.java
  Invoke-Checked java -ea -cp "$out\test" cn.groupguard.receipts.ParserTest
  Invoke-Checked javac -encoding UTF-8 --release 8 -classpath $lib -d "$out\classes" src/Parser.java src/Main.java src/Listener.java
  Invoke-Checked jar cf "$out\app.jar" -C "$out\classes" .
  Invoke-Checked "$bt\d8.bat" --min-api 26 --lib $lib --output $out "$out\app.jar"
  Invoke-Checked "$bt\aapt2.exe" link -I $lib --manifest AndroidManifest.xml -o "$out\base.apk"
  Invoke-Checked jar uf "$out\base.apk" -C $out classes.dex
  Invoke-Checked "$bt\zipalign.exe" -f 4 "$out\base.apk" "$out\aligned.apk"
  if ($CompatibilityJar) {
    # Treat the jar strictly as an archive. Only Android SDK apksigner runs.
    if ((Get-FileHash -LiteralPath $CompatibilityJar).Hash -ne 'E1299FD6FCF4DA527DD53735B56127E8EA922A321128123B9C32D619BBA1D835') {
      throw 'Unexpected compatibility archive'
    }
    $ks=Join-Path $out 'debug.keystore'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive=[IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $CompatibilityJar).Path)
    try {
      [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry('debug.keystore'),$ks)
    } finally { $archive.Dispose() }
    $apk=Join-Path $out 'GroupGuard-Receipt-0.2-compat.apk'
  } else {
    $ks=Join-Path $PSScriptRoot 'build\diagnostic.jks'
    if (!(Test-Path $ks)) {
      Invoke-Checked keytool -genkeypair -keystore $ks -alias diagnostic -keyalg RSA -keysize 3072 -validity 3650 -storepass android -keypass android -dname "CN=GroupGuard Diagnostic"
    }
    $apk=Join-Path $out 'GroupGuard-Receipt-0.2-diagnostic.apk'
  }
  try {
    Invoke-Checked "$bt\apksigner.bat" sign --ks $ks --ks-pass pass:android --out $apk "$out\aligned.apk"
  } finally {
    if ($CompatibilityJar) { Remove-Item -LiteralPath $ks }
  }
  $verified=Invoke-Checked "$bt\apksigner.bat" verify --verbose --print-certs $apk
  if ($CompatibilityJar -and !($verified -match '^Signer #1 certificate SHA-256 digest: 1e08a903aef9c3a721510b64ec764d01d3d094eb954161b62544ea8f187b5953$')) {
    throw 'Installed app certificate mismatch'
  }
  $verified | Select-String 'using v[23] scheme|certificate SHA-256'
  Get-FileHash $apk | Format-List Hash,Path
}finally{Pop-Location}
