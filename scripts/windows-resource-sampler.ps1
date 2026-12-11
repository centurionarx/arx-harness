# Samples machine-wide CPU, memory, paging, and disk counters, the busiest
# processes, and (while the disk queue is at least 4) the running scheduled
# tasks into a CSV file about every six seconds until the stop file appears.
# Counter paths are English, so the sampler expects an English Windows image;
# numbers use the invariant culture.
param(
  [Parameter(Mandatory = $true)][string]$OutFile,
  [Parameter(Mandatory = $true)][string]$StopFile,
  [int]$IntervalSeconds = 5
)
$ErrorActionPreference = 'Continue'
$counters = @(
  '\Processor(_Total)\% Processor Time',
  '\System\Processor Queue Length',
  '\Memory\Available MBytes',
  '\Memory\Committed Bytes',
  '\Memory\Commit Limit',
  '\Memory\Pages/sec',
  '\Memory\Page Faults/sec',
  '\PhysicalDisk(_Total)\% Disk Time',
  '\PhysicalDisk(_Total)\Avg. Disk Queue Length'
)
'time,cpu,queue,availMB,commitMB,commitLimitMB,pagesPerSec,faultsPerSec,diskTime,diskQueue,processes,top,tasks' | Out-File -FilePath $OutFile -Encoding utf8
$previous = @{}
while (-not (Test-Path $StopFile)) {
  try {
    $sample = (Get-Counter -Counter $counters -SampleInterval 1 -MaxSamples 1).CounterSamples
    $v = @{}
    foreach ($s in $sample) { $v[$s.Path.Split('\')[-1]] = $s.CookedValue }
    $now = Get-Date
    $procs = Get-Process | Where-Object { $_.CPU -ne $null }
    $current = @{}
    $deltas = foreach ($p in $procs) {
      $key = "$($p.Id)"
      $current[$key] = $p.CPU
      $before = if ($previous.ContainsKey($key)) { $previous[$key] } else { $p.CPU }
      [pscustomobject]@{ Name = $p.ProcessName; Id = $p.Id; Cpu = $p.CPU - $before; WsMB = [math]::Round($p.WorkingSet64 / 1MB) }
    }
    $previous = $current
    $top = ($deltas | Sort-Object Cpu -Descending | Select-Object -First 6 | ForEach-Object {
      $label = $_.Name
      if ($label -eq 'svchost') {
        $services = @(Get-CimInstance Win32_Service -Filter "ProcessId=$($_.Id)" | ForEach-Object Name) -join '+'
        if ($services) { $label = "svchost[$services]" }
      }
      "$label#$($_.Id):$([math]::Round($_.Cpu,1))s/$($_.WsMB)MB"
    }) -join ' '
    $nodeCount = @($procs | Where-Object { $_.ProcessName -eq 'node' }).Count
    $tasks = ''
    if ($v['avg. disk queue length'] -ge 4) {
      $tasks = @(Get-ScheduledTask | Where-Object State -eq 'Running' | ForEach-Object { "$($_.TaskPath)$($_.TaskName)" }) -join ' '
    }
    $line = [string]::Format([cultureinfo]::InvariantCulture,
      '{0},{1:F0},{2:F0},{3:F0},{4:F0},{5:F0},{6:F0},{7:F0},{8:F0},{9:F1},{10},"{11}","{12}"',
      $now.ToString('HH:mm:ss'), $v['% processor time'], $v['processor queue length'], $v['available mbytes'],
      ($v['committed bytes'] / 1MB), ($v['commit limit'] / 1MB), $v['pages/sec'], $v['page faults/sec'],
      $v['% disk time'], $v['avg. disk queue length'], "$($procs.Count)/node=$nodeCount", $top, $tasks)
    $line | Out-File -FilePath $OutFile -Append -Encoding utf8
  } catch {
    $message = $_.Exception.Message.Replace([string][char]34, [string][char]39)
    "$(Get-Date -Format 'HH:mm:ss'),error,,,,,,,,,,""$message""," | Out-File -FilePath $OutFile -Append -Encoding utf8
  }
  Start-Sleep -Seconds $IntervalSeconds
}
