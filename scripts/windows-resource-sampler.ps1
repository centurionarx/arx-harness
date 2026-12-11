# Samples machine-wide CPU, memory, paging, and disk counters plus the busiest
# processes every few seconds into a CSV file until the stop file appears.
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
'time,cpu,queue,availMB,commitMB,commitLimitMB,pagesPerSec,faultsPerSec,diskTime,diskQueue,processes,top' | Out-File -FilePath $OutFile -Encoding utf8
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
    $line = '{0},{1:F0},{2:F0},{3:F0},{4:F0},{5:F0},{6:F0},{7:F0},{8:F0},{9:F1},{10},"{11}"' -f `
      $now.ToString('HH:mm:ss'), $v['% processor time'], $v['processor queue length'], $v['available mbytes'],
      ($v['committed bytes'] / 1MB), ($v['commit limit'] / 1MB), $v['pages/sec'], $v['page faults/sec'],
      $v['% disk time'], $v['avg. disk queue length'], "$($procs.Count)/node=$nodeCount", $top
    if ($v['avg. disk queue length'] -ge 4) {
      $tasks = @(Get-ScheduledTask | Where-Object State -eq 'Running' | ForEach-Object { "$($_.TaskPath)$($_.TaskName)" }) -join ' '
      $line += ",""tasks: $tasks"""
    }
    $line | Out-File -FilePath $OutFile -Append -Encoding utf8
  } catch {
    "$(Get-Date -Format 'HH:mm:ss'),error,$($_.Exception.Message)" | Out-File -FilePath $OutFile -Append -Encoding utf8
  }
  Start-Sleep -Seconds $IntervalSeconds
}
