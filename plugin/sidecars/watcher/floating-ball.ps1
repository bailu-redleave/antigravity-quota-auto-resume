param(
  [string]$BridgeFile = "",
  [string]$PosFile = ""
)

$ErrorActionPreference = 'SilentlyContinue'

# Single-instance guard so only one floating ball appears on screen
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\AntigravityQuotaAutoResumeBall", [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

if (-not $BridgeFile) {
  $appData = if ($env:ANTIGRAVITY_APP_DATA_DIR) { $env:ANTIGRAVITY_APP_DATA_DIR } else { Join-Path $env:USERPROFILE ".gemini\antigravity" }
  $BridgeFile = Join-Path $appData "plugin_data\quota-auto-resume\ball_bridge.json"
}
if (-not $PosFile) {
  $PosFile = Join-Path (Split-Path $BridgeFile -Parent) "ball_pos.json"
}

$script:Bridge = $null
$script:State = $null
$script:SelectedConvId = $null
$script:SelectedConvTitle = ""
$script:EditMode = $false
$script:FailCount = 0
$script:CurrentView = "home" # home | add | settings
$script:IsTopmost = $true

function New-Brush([string]$hex) {
  return (New-Object System.Windows.Media.BrushConverter).ConvertFromString($hex)
}

function Load-BridgeInfo {
  try {
    if (Test-Path $BridgeFile) {
      $raw = [System.IO.File]::ReadAllText($BridgeFile, [System.Text.Encoding]::UTF8)
      if ($raw.Trim()) {
        $script:Bridge = $raw | ConvertFrom-Json
        return $true
      }
    }
  } catch {}
  return $false
}

function Invoke-BridgeApi([string]$Method, [string]$Path, $BodyObj = $null) {
  if (-not $script:Bridge) {
    if (-not (Load-BridgeInfo)) { return $null }
  }
  for ($try = 0; $try -lt 2; $try++) {
    try {
      $url = "http://127.0.0.1:$($script:Bridge.port)$Path"
      $wc = New-Object System.Net.WebClient
      $wc.Encoding = [System.Text.Encoding]::UTF8
      $wc.Headers.Add("x-ball-token", [string]$script:Bridge.token)
      if ($Method -eq "GET") {
        $bytes = $wc.DownloadData($url)
        $text = [System.Text.Encoding]::UTF8.GetString($bytes)
        $script:FailCount = 0
        return ($text | ConvertFrom-Json)
      } else {
        $wc.Headers.Add("Content-Type", "application/json; charset=utf-8")
        $json = if ($null -ne $BodyObj) { $BodyObj | ConvertTo-Json -Depth 6 -Compress } else { "{}" }
        $inBytes = [System.Text.Encoding]::UTF8.GetBytes($json)
        $outBytes = $wc.UploadData($url, "POST", $inBytes)
        $text = [System.Text.Encoding]::UTF8.GetString($outBytes)
        $script:FailCount = 0
        return ($text | ConvertFrom-Json)
      }
    } catch {
      if ($try -eq 0) {
        Load-BridgeInfo | Out-Null
      } else {
        $script:FailCount++
        return $null
      }
    }
  }
  return $null
}

function Format-Countdown([string]$iso) {
  if (-not $iso) { return "已满额" }
  try {
    $target = [DateTimeOffset]::Parse($iso).UtcDateTime
    $diff = $target - [DateTime]::UtcNow
    if ($diff.TotalSeconds -le 0) { return "即将重置" }
    $d = [int][Math]::Floor($diff.TotalDays)
    $h = $diff.Hours
    $m = $diff.Minutes
    if ($d -gt 0) { return "${d}天${h}时${m}分" }
    return ("{0:D2}:{1:D2}:{2:D2}" -f $h, $m, $diff.Seconds)
  } catch {
    return "未知"
  }
}

function Format-LocalTime([string]$iso) {
  if (-not $iso) { return "" }
  try {
    $dt = [DateTimeOffset]::Parse($iso).ToLocalTime()
    return $dt.ToString("MM-dd HH:mm")
  } catch {
    return ""
  }
}

function Load-BallPosition {
  try {
    if (Test-Path $PosFile) {
      $raw = [System.IO.File]::ReadAllText($PosFile, [System.Text.Encoding]::UTF8)
      $p = $raw | ConvertFrom-Json
      if ($null -ne $p.left -and $null -ne $p.top) {
        return @{ Left = [double]$p.left; Top = [double]$p.top }
      }
    }
  } catch {}
  $wa = [System.Windows.SystemParameters]::WorkArea
  return @{ Left = ($wa.Right - 102); Top = ($wa.Bottom - 168) }
}

function Save-BallPosition([double]$left, [double]$top) {
  try {
    $dir = Split-Path $PosFile -Parent
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $json = (@{ left = [Math]::Round($left); top = [Math]::Round($top) } | ConvertTo-Json -Compress)
    [System.IO.File]::WriteAllText($PosFile, $json, [System.Text.Encoding]::UTF8)
  } catch {}
}

function Build-ArcGeometry([double]$pct) {
  $clamped = [Math]::Max(0.0, [Math]::Min(100.0, $pct))
  $cx = 34.0; $cy = 34.0; $r = 31.0
  if ($clamped -le 0.1) { return $null }
  if ($clamped -ge 99.9) {
    $g = New-Object System.Windows.Media.EllipseGeometry (New-Object System.Windows.Point($cx, $cy)), $r, $r
    return $g
  }
  $angleRad = ($clamped / 100.0) * 2.0 * [Math]::PI
  $startPt = New-Object System.Windows.Point($cx, ($cy - $r))
  $endX = $cx + $r * [Math]::Sin($angleRad)
  $endY = $cy - $r * [Math]::Cos($angleRad)
  $endPt = New-Object System.Windows.Point($endX, $endY)

  $seg = New-Object System.Windows.Media.ArcSegment
  $seg.Point = $endPt
  $seg.Size = New-Object System.Windows.Size($r, $r)
  $seg.IsLargeArc = ($clamped -gt 50.0)
  $seg.SweepDirection = [System.Windows.Media.SweepDirection]::Clockwise

  $fig = New-Object System.Windows.Media.PathFigure
  $fig.StartPoint = $startPt
  $fig.IsClosed = $false
  $fig.Segments.Add($seg)

  $pg = New-Object System.Windows.Media.PathGeometry
  $pg.Figures.Add($fig)
  return $pg
}

# ============================================================================
# 1. Floating Orb Window (With Dynamic Circular Progress Arc & Glow)
# ============================================================================
[xml]$orbXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Quota Auto-Resume 悬浮球"
        Width="88" Height="88"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize">
  <Grid x:Name="OrbRoot" Width="88" Height="88" Background="Transparent" Cursor="Hand">
    <Grid Width="68" Height="68" HorizontalAlignment="Center" VerticalAlignment="Center">
      <!-- Frosted dark orb body -->
      <Ellipse x:Name="OrbBody" Width="64" Height="64" Stroke="#273449" StrokeThickness="1.2">
        <Ellipse.Fill>
          <RadialGradientBrush GradientOrigin="0.35,0.28" Center="0.5,0.5" RadiusX="0.65" RadiusY="0.65">
            <GradientStop Color="#F21E293B" Offset="0"/>
            <GradientStop Color="#F60B1120" Offset="1"/>
          </RadialGradientBrush>
        </Ellipse.Fill>
        <Ellipse.Effect>
          <DropShadowEffect x:Name="OrbShadow" Color="#000000" BlurRadius="16" ShadowDepth="2" Opacity="0.72"/>
        </Ellipse.Effect>
      </Ellipse>

      <!-- Track ring -->
      <Ellipse Width="62" Height="62" Stroke="#1E293B" StrokeThickness="3.2" Fill="Transparent"/>

      <!-- Dynamic 5h quota progress arc -->
      <Path x:Name="OrbArc" Stroke="#10B981" StrokeThickness="3.4" StrokeStartLineCap="Round" StrokeEndLineCap="Round" Fill="Transparent">
        <Path.Effect>
          <DropShadowEffect x:Name="ArcGlow" Color="#10B981" BlurRadius="7" ShadowDepth="0" Opacity="0.55"/>
        </Path.Effect>
      </Path>

      <!-- Center dual readout -->
      <StackPanel VerticalAlignment="Center" HorizontalAlignment="Center" IsHitTestVisible="False">
        <TextBlock x:Name="OrbPctText"
                   Text="--%"
                   Foreground="#FFFFFF"
                   FontFamily="Microsoft YaHei UI"
                   FontSize="15"
                   FontWeight="Bold"
                   HorizontalAlignment="Center"/>
        <TextBlock x:Name="OrbSubText"
                   Text="＋监控"
                   Foreground="#38BDF8"
                   FontFamily="Microsoft YaHei UI"
                   FontSize="9.8"
                   FontWeight="SemiBold"
                   Margin="0,1,0,0"
                   HorizontalAlignment="Center"/>
      </StackPanel>

      <!-- Corner live badge when tasks are active -->
      <Border x:Name="OrbCountBadge"
              Visibility="Collapsed"
              MinWidth="18" Height="18"
              CornerRadius="9"
              Background="#10B981"
              BorderBrush="#0B1120"
              BorderThickness="1.5"
              Padding="4,0"
              HorizontalAlignment="Right"
              VerticalAlignment="Top"
              Margin="0,-1,-1,0"
              IsHitTestVisible="False">
        <TextBlock x:Name="OrbCountText" Text="1" Foreground="#06121A" FontFamily="Microsoft YaHei UI" FontSize="10" FontWeight="Bold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
      </Border>
    </Grid>
  </Grid>
</Window>
"@

$orbReader = New-Object System.Xml.XmlNodeReader $orbXaml
$orbWin = [Windows.Markup.XamlReader]::Load($orbReader)
$orbRoot       = $orbWin.FindName("OrbRoot")
$orbBody       = $orbWin.FindName("OrbBody")
$orbArc        = $orbWin.FindName("OrbArc")
$arcGlow       = $orbWin.FindName("ArcGlow")
$orbPctText    = $orbWin.FindName("OrbPctText")
$orbSubText    = $orbWin.FindName("OrbSubText")
$orbCountBadge = $orbWin.FindName("OrbCountBadge")
$orbCountText  = $orbWin.FindName("OrbCountText")

$pos = Load-BallPosition
$vLeft = [System.Windows.SystemParameters]::VirtualScreenLeft
$vTop = [System.Windows.SystemParameters]::VirtualScreenTop
$vRight = $vLeft + [System.Windows.SystemParameters]::VirtualScreenWidth - 88
$vBottom = $vTop + [System.Windows.SystemParameters]::VirtualScreenHeight - 88
$orbWin.Left = [Math]::Max($vLeft, [Math]::Min($vRight, $pos.Left))
$orbWin.Top  = [Math]::Max($vTop,  [Math]::Min($vBottom, $pos.Top))

# Subtle hover glow on orb
$orbRoot.Add_MouseEnter({ $orbBody.Stroke = New-Brush "#475569" })
$orbRoot.Add_MouseLeave({ $orbBody.Stroke = New-Brush "#273449" })

# ============================================================================
# 2. Floating Management Card Window XAML (Sleek Dark ScrollBars & Buttons)
# ============================================================================
[xml]$panelXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="配额自动续跑管理"
        Width="416" Height="610"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize">
  <Window.Resources>
    <!-- Slim dark scrollbar -->
    <Style TargetType="ScrollBar">
      <Setter Property="Width" Value="6"/>
      <Setter Property="Background" Value="Transparent"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="ScrollBar">
            <Grid Background="Transparent">
              <Track x:Name="PART_Track" IsDirectionReversed="True">
                <Track.Thumb>
                  <Thumb>
                    <Thumb.Template>
                      <ControlTemplate TargetType="Thumb">
                        <Border Background="#334155" CornerRadius="3" Margin="1,2"/>
                      </ControlTemplate>
                    </Thumb.Template>
                  </Thumb>
                </Track.Thumb>
              </Track>
            </Grid>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <!-- Rounded Dark Button -->
    <Style x:Key="DarkBtn" TargetType="Button">
      <Setter Property="Background" Value="#1E293B"/>
      <Setter Property="Foreground" Value="#F1F5F9"/>
      <Setter Property="BorderBrush" Value="#334155"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Padding" Value="9,4"/>
      <Setter Property="FontFamily" Value="Microsoft YaHei UI"/>
      <Setter Property="FontSize" Value="11.5"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="7" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Opacity" Value="0.86"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter TargetName="bd" Property="Opacity" Value="0.72"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <!-- Rounded Dark TextBox -->
    <Style x:Key="DarkInput" TargetType="TextBox">
      <Setter Property="Background" Value="#090F1D"/>
      <Setter Property="Foreground" Value="#F8FAFC"/>
      <Setter Property="BorderBrush" Value="#334155"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="CaretBrush" Value="#38BDF8"/>
      <Setter Property="Padding" Value="8,5"/>
      <Setter Property="FontFamily" Value="Microsoft YaHei UI"/>
      <Setter Property="FontSize" Value="12"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="TextBox">
            <Border x:Name="ibd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="7">
              <ScrollViewer x:Name="PART_ContentHost" Margin="1"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsKeyboardFocused" Value="True">
                <Setter TargetName="ibd" Property="BorderBrush" Value="#38BDF8"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>

  <Border Margin="8" Background="#F70D1526" BorderBrush="#2D3D56" BorderThickness="1.2" CornerRadius="16">
    <Border.Effect>
      <DropShadowEffect Color="#000000" BlurRadius="22" ShadowDepth="5" Opacity="0.75"/>
    </Border.Effect>
    <Grid>
      <Grid.RowDefinitions>
        <RowDefinition Height="Auto"/>
        <RowDefinition Height="*"/>
        <RowDefinition Height="Auto"/>
      </Grid.RowDefinitions>

      <!-- Header -->
      <Border x:Name="HeaderDrag" Grid.Row="0" Background="#141F35" CornerRadius="16,16,0,0" Padding="14,10" BorderBrush="#1E293B" BorderThickness="0,0,0,1" Cursor="SizeAll">
        <DockPanel LastChildFill="True">
          <StackPanel DockPanel.Dock="Right" Orientation="Horizontal">
            <Button x:Name="BtnSettingsTab" Content="设置/日志" Style="{StaticResource DarkBtn}" Padding="8,3" FontSize="11" Margin="0,0,5,0"/>
            <Button x:Name="BtnRefresh" Content="刷新" Style="{StaticResource DarkBtn}" Padding="8,3" FontSize="11" Margin="0,0,5,0"/>
            <Button x:Name="BtnClosePanel" Content="×" Style="{StaticResource DarkBtn}" Padding="8,2" FontSize="13" FontWeight="Bold"/>
          </StackPanel>
          <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
            <Ellipse x:Name="LiveDot" Width="8" Height="8" Fill="#10B981" Margin="0,0,7,0" VerticalAlignment="Center"/>
            <TextBlock Text="配额自动续跑" Foreground="#FFFFFF" FontFamily="Microsoft YaHei UI" FontSize="14" FontWeight="Bold" VerticalAlignment="Center"/>
            <Border Background="#16324F" CornerRadius="9" Padding="7,2" Margin="7,0,0,0" VerticalAlignment="Center">
              <TextBlock Text="5h + 周" Foreground="#7DD3FC" FontFamily="Microsoft YaHei UI" FontSize="10" FontWeight="Bold"/>
            </Border>
          </StackPanel>
        </DockPanel>
      </Border>

      <!-- HOME VIEW -->
      <Grid x:Name="HomeView" Grid.Row="1" Margin="13,10,13,8">
        <Grid.RowDefinitions>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="*"/>
        </Grid.RowDefinitions>

        <!-- Dual-Window Quota Box -->
        <Border Grid.Row="0" Background="#121C30" BorderBrush="#23314A" BorderThickness="1" CornerRadius="11" Padding="10,8" Margin="0,0,0,10">
          <StackPanel x:Name="QuotaContainer"/>
        </Border>

        <!-- Primary Add Button -->
        <Button x:Name="BtnOpenAdd" Grid.Row="1" Height="42" Margin="0,0,0,11" Cursor="Hand" BorderThickness="0">
          <Button.Template>
            <ControlTemplate TargetType="Button">
              <Border x:Name="addBd" CornerRadius="10">
                <Border.Background>
                  <LinearGradientBrush StartPoint="0,0" EndPoint="1,0">
                    <GradientStop Color="#10B981" Offset="0"/>
                    <GradientStop Color="#0284C7" Offset="1"/>
                  </LinearGradientBrush>
                </Border.Background>
                <Border.Effect>
                  <DropShadowEffect Color="#0EA5E9" BlurRadius="10" ShadowDepth="0" Opacity="0.32"/>
                </Border.Effect>
                <TextBlock Text="＋ 添加需要长期监控的对话" Foreground="#FFFFFF" FontFamily="Microsoft YaHei UI" FontSize="13.5" FontWeight="Bold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
              </Border>
              <ControlTemplate.Triggers>
                <Trigger Property="IsMouseOver" Value="True">
                  <Setter TargetName="addBd" Property="Opacity" Value="0.9"/>
                </Trigger>
              </ControlTemplate.Triggers>
            </ControlTemplate>
          </Button.Template>
        </Button>

        <DockPanel Grid.Row="2" Margin="2,0,2,6">
          <TextBlock x:Name="TaskCountLabel" Text="已添加的监控对话 (0)" Foreground="#E2E8F0" FontFamily="Microsoft YaHei UI" FontSize="12" FontWeight="Bold"/>
          <TextBlock Text="仅监控你手动添加的对话" DockPanel.Dock="Right" Foreground="#64748B" FontFamily="Microsoft YaHei UI" FontSize="11"/>
        </DockPanel>

        <ScrollViewer Grid.Row="3" VerticalScrollBarVisibility="Auto">
          <StackPanel x:Name="TaskListPanel"/>
        </ScrollViewer>
      </Grid>

      <!-- ADD / EDIT CONVERSATION VIEW -->
      <Grid x:Name="AddView" Grid.Row="1" Margin="13,10,13,8" Visibility="Collapsed">
        <Grid.RowDefinitions>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="*"/>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="Auto"/>
        </Grid.RowDefinitions>

        <DockPanel Grid.Row="0" Margin="0,0,0,8">
          <Button x:Name="BtnBackHome" DockPanel.Dock="Left" Content="← 返回" Style="{StaticResource DarkBtn}"/>
          <Button x:Name="BtnRefreshConvs" DockPanel.Dock="Right" Content="刷新列表" Style="{StaticResource DarkBtn}"/>
          <TextBlock x:Name="AddViewTitle" Text="选择要长期监控的对话" Foreground="#FFFFFF" FontFamily="Microsoft YaHei UI" FontSize="13" FontWeight="Bold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
        </DockPanel>

        <!-- Search Box with Placeholder -->
        <Grid x:Name="SearchGrid" Grid.Row="1" Margin="0,0,0,8">
          <TextBox x:Name="SearchConvBox" Style="{StaticResource DarkInput}" Height="32"/>
          <TextBlock x:Name="SearchPlaceholder" Text="输入关键词搜索对话标题..." Foreground="#64748B" FontFamily="Microsoft YaHei UI" FontSize="12" Margin="11,0,0,0" VerticalAlignment="Center" IsHitTestVisible="False"/>
        </Grid>

        <ScrollViewer x:Name="ConvScroll" Grid.Row="2" VerticalScrollBarVisibility="Auto" Margin="0,0,0,8">
          <StackPanel x:Name="ConvPickerPanel"/>
        </ScrollViewer>

        <!-- Task Rule Config -->
        <Border Grid.Row="3" Background="#121C30" BorderBrush="#23314A" BorderThickness="1" CornerRadius="10" Padding="10,8" Margin="0,0,0,8">
          <StackPanel>
            <Grid Margin="0,0,0,7">
              <Grid.ColumnDefinitions>
                <ColumnDefinition Width="1.15*"/>
                <ColumnDefinition Width="8"/>
                <ColumnDefinition Width="1*"/>
              </Grid.ColumnDefinitions>
              <StackPanel Grid.Column="0">
                <TextBlock Text="校验模型池" Foreground="#94A3B8" FontFamily="Microsoft YaHei UI" FontSize="11" Margin="0,0,0,3"/>
                <ComboBox x:Name="AddGroupCombo" Height="27" FontFamily="Microsoft YaHei UI" FontSize="11.5"/>
              </StackPanel>
              <StackPanel Grid.Column="2">
                <TextBlock Text="恢复阈值 (5h% / 周%)" Foreground="#94A3B8" FontFamily="Microsoft YaHei UI" FontSize="11" Margin="0,0,0,3"/>
                <Grid>
                  <Grid.ColumnDefinitions>
                    <ColumnDefinition Width="*"/>
                    <ColumnDefinition Width="6"/>
                    <ColumnDefinition Width="*"/>
                  </Grid.ColumnDefinitions>
                  <TextBox x:Name="AddMin5hBox" Grid.Column="0" Style="{StaticResource DarkInput}" Text="20" Height="27" Padding="6,3"/>
                  <TextBox x:Name="AddMinWeeklyBox" Grid.Column="2" Style="{StaticResource DarkInput}" Text="5" Height="27" Padding="6,3"/>
                </Grid>
              </StackPanel>
            </Grid>

            <CheckBox x:Name="AddWaitNowCheck" Content="该对话已因额度停住（勾上后，等双窗口恢复立即唤醒它）"
                      Foreground="#FDE68A" FontFamily="Microsoft YaHei UI" FontSize="11.5" Margin="0,2,0,7"/>

            <TextBlock Text="额度恢复后自动发送的继续指令" Foreground="#94A3B8" FontFamily="Microsoft YaHei UI" FontSize="11" Margin="0,0,0,3"/>
            <TextBox x:Name="AddPromptBox" Style="{StaticResource DarkInput}" Height="46" TextWrapping="Wrap" AcceptsReturn="False"
                     Text="配额已恢复充足，请检查当前任务进度并从中断处继续完成剩余工作；全部完成后请提醒我关闭监控。"/>
          </StackPanel>
        </Border>

        <Button x:Name="BtnConfirmAdd" Grid.Row="4" Height="38" Cursor="Hand" BorderThickness="0">
          <Button.Template>
            <ControlTemplate TargetType="Button">
              <Border x:Name="okBd" Background="#10B981" CornerRadius="9">
                <TextBlock x:Name="ConfirmBtnText" Text="✓ 确认添加到长期监控" Foreground="#FFFFFF" FontFamily="Microsoft YaHei UI" FontSize="13" FontWeight="Bold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
              </Border>
              <ControlTemplate.Triggers>
                <Trigger Property="IsMouseOver" Value="True">
                  <Setter TargetName="okBd" Property="Background" Value="#059669"/>
                </Trigger>
              </ControlTemplate.Triggers>
            </ControlTemplate>
          </Button.Template>
        </Button>
      </Grid>

      <!-- SETTINGS & LOGS VIEW -->
      <Grid x:Name="SettingsView" Grid.Row="1" Margin="13,10,13,8" Visibility="Collapsed">
        <Grid.RowDefinitions>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="Auto"/>
          <RowDefinition Height="*"/>
        </Grid.RowDefinitions>

        <DockPanel Grid.Row="0" Margin="0,0,0,8">
          <Button x:Name="BtnSettingsBack" DockPanel.Dock="Left" Content="← 返回主页" Style="{StaticResource DarkBtn}"/>
          <TextBlock Text="默认策略与运行日志" Foreground="#FFFFFF" FontFamily="Microsoft YaHei UI" FontSize="13" FontWeight="Bold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
        </DockPanel>

        <Border Grid.Row="1" Background="#121C30" BorderBrush="#23314A" BorderThickness="1" CornerRadius="10" Padding="10,9" Margin="0,0,0,10">
          <StackPanel>
            <Grid Margin="0,0,0,7">
              <Grid.ColumnDefinitions>
                <ColumnDefinition Width="*"/>
                <ColumnDefinition Width="8"/>
                <ColumnDefinition Width="*"/>
                <ColumnDefinition Width="8"/>
                <ColumnDefinition Width="*"/>
              </Grid.ColumnDefinitions>
              <StackPanel Grid.Column="0">
                <TextBlock Text="默认 5h%" Foreground="#94A3B8" FontSize="10.5" Margin="0,0,0,2"/>
                <TextBox x:Name="SetMin5hBox" Style="{StaticResource DarkInput}" Height="27" Padding="6,3"/>
              </StackPanel>
              <StackPanel Grid.Column="2">
                <TextBlock Text="默认 周%" Foreground="#94A3B8" FontSize="10.5" Margin="0,0,0,2"/>
                <TextBox x:Name="SetMinWBox" Style="{StaticResource DarkInput}" Height="27" Padding="6,3"/>
              </StackPanel>
              <StackPanel Grid.Column="4">
                <TextBlock Text="巡检间隔(秒)" Foreground="#94A3B8" FontSize="10.5" Margin="0,0,0,2"/>
                <TextBox x:Name="SetPollBox" Style="{StaticResource DarkInput}" Height="27" Padding="6,3"/>
              </StackPanel>
            </Grid>
            <CheckBox x:Name="SetAutoLaunchCheck" Content="Antigravity 启动时自动显示桌面悬浮球" Foreground="#E2E8F0" FontFamily="Microsoft YaHei UI" FontSize="11.5" Margin="0,2,0,8"/>
            <Button x:Name="BtnSaveSettings" Content="保存默认设置" Style="{StaticResource DarkBtn}" Background="#0369A1" BorderBrush="#0284C7" Foreground="#FFFFFF" Height="30"/>
          </StackPanel>
        </Border>

        <TextBlock Grid.Row="2" Text="最近运行日志" Foreground="#CBD5E1" FontFamily="Microsoft YaHei UI" FontSize="12" FontWeight="Bold" Margin="2,0,0,5"/>
        <ScrollViewer Grid.Row="3" VerticalScrollBarVisibility="Auto">
          <StackPanel x:Name="LogsPanel"/>
        </ScrollViewer>
      </Grid>

      <!-- Footer -->
      <Border Grid.Row="2" Background="#090F1D" CornerRadius="0,0,16,16" Padding="13,7" BorderBrush="#1E293B" BorderThickness="0,1,0,0">
        <TextBlock x:Name="StatusFooterText" Text="就绪 · 点击上方绿色按钮添加需要长期监控的对话" Foreground="#94A3B8" FontFamily="Microsoft YaHei UI" FontSize="11" TextTrimming="CharacterEllipsis"/>
      </Border>
    </Grid>
  </Border>
</Window>
"@

$panelReader = New-Object System.Xml.XmlNodeReader $panelXaml
$panelWin = [Windows.Markup.XamlReader]::Load($panelReader)

$headerDrag        = $panelWin.FindName("HeaderDrag")
$liveDot           = $panelWin.FindName("LiveDot")
$btnSettingsTab    = $panelWin.FindName("BtnSettingsTab")
$btnRefresh        = $panelWin.FindName("BtnRefresh")
$btnClosePanel     = $panelWin.FindName("BtnClosePanel")
$homeView          = $panelWin.FindName("HomeView")
$addView           = $panelWin.FindName("AddView")
$settingsView      = $panelWin.FindName("SettingsView")
$quotaContainer    = $panelWin.FindName("QuotaContainer")
$btnOpenAdd        = $panelWin.FindName("BtnOpenAdd")
$taskCountLabel    = $panelWin.FindName("TaskCountLabel")
$taskListPanel     = $panelWin.FindName("TaskListPanel")
$btnBackHome       = $panelWin.FindName("BtnBackHome")
$btnRefreshConvs   = $panelWin.FindName("BtnRefreshConvs")
$addViewTitle      = $panelWin.FindName("AddViewTitle")
$searchGrid        = $panelWin.FindName("SearchGrid")
$searchConvBox     = $panelWin.FindName("SearchConvBox")
$searchPlaceholder = $panelWin.FindName("SearchPlaceholder")
$convScroll        = $panelWin.FindName("ConvScroll")
$convPickerPanel   = $panelWin.FindName("ConvPickerPanel")
$addGroupCombo     = $panelWin.FindName("AddGroupCombo")
$addMin5hBox       = $panelWin.FindName("AddMin5hBox")
$addMinWeeklyBox   = $panelWin.FindName("AddMinWeeklyBox")
$addWaitNowCheck   = $panelWin.FindName("AddWaitNowCheck")
$addPromptBox      = $panelWin.FindName("AddPromptBox")
$btnConfirmAdd     = $panelWin.FindName("BtnConfirmAdd")
$btnSettingsBack   = $panelWin.FindName("BtnSettingsBack")
$setMin5hBox       = $panelWin.FindName("SetMin5hBox")
$setMinWBox        = $panelWin.FindName("SetMinWBox")
$setPollBox        = $panelWin.FindName("SetPollBox")
$setAutoLaunchChk  = $panelWin.FindName("SetAutoLaunchCheck")
$btnSaveSettings   = $panelWin.FindName("BtnSaveSettings")
$logsPanel         = $panelWin.FindName("LogsPanel")
$statusFooterText  = $panelWin.FindName("StatusFooterText")
$darkBtnStyle      = $panelWin.Resources["DarkBtn"]

function Set-Footer([string]$msg, [string]$colorHex = "#94A3B8") {
  $statusFooterText.Text = $msg
  $statusFooterText.Foreground = New-Brush $colorHex
}

function Position-PanelNearOrb {
  $wa = [System.Windows.SystemParameters]::WorkArea
  $pw = $panelWin.Width
  $ph = $panelWin.Height
  $orbCenterX = $orbWin.Left + ($orbWin.Width / 2)
  if ($orbCenterX -gt ($wa.Left + $wa.Width / 2)) {
    $left = $orbWin.Left - $pw - 4
  } else {
    $left = $orbWin.Left + $orbWin.Width + 4
  }
  $top = $orbWin.Top + ($orbWin.Height / 2) - ($ph / 2)
  $panelWin.Left = [Math]::Max($wa.Left + 4, [Math]::Min($wa.Right - $pw - 4, $left))
  $panelWin.Top  = [Math]::Max($wa.Top + 4,  [Math]::Min($wa.Bottom - $ph - 4, $top))
}

function Switch-View([string]$viewName) {
  $script:CurrentView = $viewName
  $homeView.Visibility     = if ($viewName -eq "home")     { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }
  $addView.Visibility      = if ($viewName -eq "add")      { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }
  $settingsView.Visibility = if ($viewName -eq "settings") { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }
  if ($viewName -eq "add")      { Render-ConvPicker }
  if ($viewName -eq "settings") { Render-SettingsAndLogs }
}

function Update-OrbVisual {
  $st = $script:State
  if (-not $st) {
    $orbPctText.Text = "离线"
    $orbSubText.Text = "重连中"
    $orbArc.Stroke = New-Brush "#64748B"
    $orbArc.Data = Build-ArcGeometry 100
    $orbCountBadge.Visibility = [System.Windows.Visibility]::Collapsed
    $liveDot.Fill = New-Brush "#64748B"
    return
  }

  $groups = @($st.quota.groups)
  $tasks  = @($st.tasks)
  $waiting = @($tasks | Where-Object { $_.status -eq "waiting_quota" })
  $armed   = @($tasks | Where-Object { $_.status -eq "armed" })
  $activeCount = $waiting.Count + $armed.Count

  $dispPct = $null
  $tooltipLines = @("Quota Auto-Resume（左键打开 / 拖动位置 / 右键菜单）")
  foreach ($g in $groups) {
    $p5 = if ($g.bucket5h.present) { [Math]::Round([double]$g.bucket5h.remainingPct, 1) } else { 100.0 }
    $pw = if ($g.bucketWeekly.present) { [Math]::Round([double]$g.bucketWeekly.remainingPct, 1) } else { 100.0 }
    $tooltipLines += "$($g.displayName): 5h=${p5}% | 周=${pw}%"
    if ($g.displayName -match "Gemini") { $dispPct = $p5 }
    elseif ($null -eq $dispPct) { $dispPct = $p5 }
  }
  if ($null -eq $dispPct) { $dispPct = 0.0 }

  $orbPctText.Text = "$([Math]::Round($dispPct))%"
  $orbArc.Data = Build-ArcGeometry $dispPct

  $ringHex = "#38BDF8"
  if ($waiting.Count -gt 0) {
    $ringHex = "#F59E0B"
    $orbSubText.Text = "等恢复"
    $orbSubText.Foreground = New-Brush "#FBBF24"
    $orbCountBadge.Background = New-Brush "#F59E0B"
    $orbCountText.Text = [string]$waiting.Count
    $orbCountBadge.Visibility = [System.Windows.Visibility]::Visible
    $liveDot.Fill = New-Brush "#F59E0B"
    $tooltipLines += "状态：$($waiting.Count) 个对话正在等待双窗口额度恢复"
  } elseif ($activeCount -gt 0) {
    $ringHex = if ($dispPct -le 15) { "#EF4444" } else { "#10B981" }
    $orbSubText.Text = "监控中"
    $orbSubText.Foreground = New-Brush "#34D399"
    $orbCountBadge.Background = New-Brush "#10B981"
    $orbCountText.Text = [string]$activeCount
    $orbCountBadge.Visibility = [System.Windows.Visibility]::Visible
    $liveDot.Fill = New-Brush "#10B981"
    $tooltipLines += "状态：正在长期监控 $activeCount 个对话"
  } else {
    $ringHex = if ($dispPct -le 15) { "#EF4444" } else { "#38BDF8" }
    $orbSubText.Text = "＋监控"
    $orbSubText.Foreground = New-Brush "#38BDF8"
    $orbCountBadge.Visibility = [System.Windows.Visibility]::Collapsed
    $liveDot.Fill = New-Brush "#10B981"
    $tooltipLines += "点击悬浮球，添加需要长期监控的对话"
  }

  $orbArc.Stroke = New-Brush $ringHex
  $arcGlow.Color = [System.Windows.Media.ColorConverter]::ConvertFromString($ringHex)
  $orbRoot.ToolTip = ($tooltipLines -join "`n")
}

function Render-QuotaSection {
  $quotaContainer.Children.Clear()
  $groups = @($script:State.quota.groups)
  if ($groups.Count -eq 0) {
    $tb = New-Object System.Windows.Controls.TextBlock
    $tb.Text = "正在连接本地 Language Server 读取双窗口配额..."
    $tb.Foreground = New-Brush "#94A3B8"
    $tb.FontSize = 11.5
    $quotaContainer.Children.Add($tb) | Out-Null
    return
  }

  foreach ($g in $groups) {
    $gPanel = New-Object System.Windows.Controls.StackPanel
    $gPanel.Margin = New-Object System.Windows.Thickness(0, 2, 0, 6)

    $titleTb = New-Object System.Windows.Controls.TextBlock
    $titleTb.Text = if ($g.displayName -match "Gemini") { "Gemini 模型池" } elseif ($g.displayName -match "Claude|GPT") { "Claude / GPT 模型池" } else { $g.displayName }
    $titleTb.Foreground = New-Brush "#E2E8F0"
    $titleTb.FontFamily = New-Object System.Windows.Media.FontFamily("Microsoft YaHei UI")
    $titleTb.FontSize = 11.5
    $titleTb.FontWeight = [System.Windows.FontWeights]::Bold
    $titleTb.Margin = New-Object System.Windows.Thickness(0, 0, 0, 4)
    $gPanel.Children.Add($titleTb) | Out-Null

    $grid = New-Object System.Windows.Controls.Grid
    $c1 = New-Object System.Windows.Controls.ColumnDefinition
    $c2 = New-Object System.Windows.Controls.ColumnDefinition; $c2.Width = New-Object System.Windows.GridLength(8)
    $c3 = New-Object System.Windows.Controls.ColumnDefinition
    $grid.ColumnDefinitions.Add($c1)
    $grid.ColumnDefinitions.Add($c2)
    $grid.ColumnDefinitions.Add($c3)

    $wins = @(
      @{ Col = 0; Tag = "5h 窗口"; Bucket = $g.bucket5h; Color = "#38BDF8" },
      @{ Col = 2; Tag = "周窗口"; Bucket = $g.bucketWeekly; Color = "#C084FC" }
    )
    foreach ($w in $wins) {
      $b = $w.Bucket
      $pct = if ($b -and $b.present) { [Math]::Round([double]$b.remainingPct, 1) } else { 100 }
      $cd  = if ($b -and $b.present) { Format-Countdown $b.resetTime } else { "不限" }
      $barHex = if ($pct -le 15) { "#EF4444" } elseif ($pct -le 35) { "#F59E0B" } else { "#10B981" }

      $box = New-Object System.Windows.Controls.Border
      $box.Background = New-Brush "#090F1D"
      $box.BorderBrush = New-Brush "#1B2840"
      $box.BorderThickness = New-Object System.Windows.Thickness(1)
      $box.CornerRadius = New-Object System.Windows.CornerRadius(7)
      $box.Padding = New-Object System.Windows.Thickness(8, 5, 8, 5)
      [System.Windows.Controls.Grid]::SetColumn($box, $w.Col)

      $sp = New-Object System.Windows.Controls.StackPanel
      $topDock = New-Object System.Windows.Controls.DockPanel
      $tagTb = New-Object System.Windows.Controls.TextBlock
      $tagTb.Text = $w.Tag
      $tagTb.Foreground = New-Brush $w.Color
      $tagTb.FontSize = 10.5
      $tagTb.FontWeight = [System.Windows.FontWeights]::SemiBold

      $pctTb = New-Object System.Windows.Controls.TextBlock
      $pctTb.Text = "${pct}%"
      $pctTb.Foreground = New-Brush $barHex
      $pctTb.FontSize = 11.5
      $pctTb.FontWeight = [System.Windows.FontWeights]::Bold
      [System.Windows.Controls.DockPanel]::SetDock($pctTb, [System.Windows.Controls.Dock]::Right)

      $topDock.Children.Add($pctTb) | Out-Null
      $topDock.Children.Add($tagTb) | Out-Null
      $sp.Children.Add($topDock) | Out-Null

      $barBg = New-Object System.Windows.Controls.Border
      $barBg.Height = 5
      $barBg.Background = New-Brush "#1E293B"
      $barBg.CornerRadius = New-Object System.Windows.CornerRadius(2.5)
      $barBg.Margin = New-Object System.Windows.Thickness(0, 4, 0, 3)

      $barFill = New-Object System.Windows.Controls.Border
      $barFill.Height = 5
      $barFill.HorizontalAlignment = [System.Windows.HorizontalAlignment]::Left
      $barFill.Width = [Math]::Max(3, [Math]::Round($pct * 1.50))
      $barFill.Background = New-Brush $barHex
      $barFill.CornerRadius = New-Object System.Windows.CornerRadius(2.5)
      $barBg.Child = $barFill
      $sp.Children.Add($barBg) | Out-Null

      $cdTb = New-Object System.Windows.Controls.TextBlock
      $cdTb.Text = "重置: $cd"
      $cdTb.Foreground = New-Brush "#94A3B8"
      $cdTb.FontSize = 10
      $sp.Children.Add($cdTb) | Out-Null

      $box.Child = $sp
      $grid.Children.Add($box) | Out-Null
    }

    $gPanel.Children.Add($grid) | Out-Null
    $quotaContainer.Children.Add($gPanel) | Out-Null
  }
}

function New-SmallActionBtn([string]$label, [string]$bgHex, [string]$borderHex, [string]$fgHex) {
  $btn = New-Object System.Windows.Controls.Button
  $btn.Style = $darkBtnStyle
  $btn.Content = $label
  $btn.Background = New-Brush $bgHex
  $btn.BorderBrush = New-Brush $borderHex
  $btn.Foreground = New-Brush $fgHex
  $btn.Padding = New-Object System.Windows.Thickness(8, 3, 8, 3)
  $btn.Margin = New-Object System.Windows.Thickness(0, 0, 5, 4)
  $btn.FontSize = 11
  return $btn
}

function Open-EditTask($taskObj) {
  $script:EditMode = $true
  $script:SelectedConvId = [string]$taskObj.conversationId
  $script:SelectedConvTitle = [string]$taskObj.title
  $addViewTitle.Text = "编辑监控规则"
  $searchGrid.Visibility = [System.Windows.Visibility]::Collapsed
  $convScroll.Visibility = [System.Windows.Visibility]::Collapsed
  $btnRefreshConvs.Visibility = [System.Windows.Visibility]::Collapsed
  Populate-GroupCombo ([string]$taskObj.modelGroup)
  $addMin5hBox.Text = [string]$taskObj.min5hPct
  $addMinWeeklyBox.Text = [string]$taskObj.minWeeklyPct
  $addWaitNowCheck.IsChecked = ($taskObj.status -eq "waiting_quota")
  $addPromptBox.Text = [string]$taskObj.resumePrompt
  Switch-View "add"
  Set-Footer "正在编辑「$($taskObj.title)」，修改后点底部保存" "#7DD3FC"
}

function Open-AddPicker {
  $script:EditMode = $false
  $script:SelectedConvId = $null
  $script:SelectedConvTitle = ""
  $addViewTitle.Text = "选择要长期监控的对话"
  $searchGrid.Visibility = [System.Windows.Visibility]::Visible
  $convScroll.Visibility = [System.Windows.Visibility]::Visible
  $btnRefreshConvs.Visibility = [System.Windows.Visibility]::Visible
  $searchConvBox.Text = ""
  $searchPlaceholder.Visibility = [System.Windows.Visibility]::Visible
  if ($script:State -and $script:State.settings) {
    $addMin5hBox.Text = [string]$script:State.settings.defaultMin5hPct
    $addMinWeeklyBox.Text = [string]$script:State.settings.defaultMinWeeklyPct
    $addPromptBox.Text = [string]$script:State.settings.defaultResumePrompt
  }
  $addWaitNowCheck.IsChecked = $false
  Refresh-All
  Switch-View "add"
  Set-Footer "请点选列表中的对话，再点底部绿色确认按钮" "#94A3B8"
}

function Render-TaskList {
  $taskListPanel.Children.Clear()
  $tasks = @($script:State.tasks)
  $taskCountLabel.Text = "已添加的监控对话 ($($tasks.Count))"

  if ($tasks.Count -eq 0) {
    $emptyCard = New-Object System.Windows.Controls.Border
    $emptyCard.Background = New-Brush "#121C30"
    $emptyCard.BorderBrush = New-Brush "#1E2D45"
    $emptyCard.BorderThickness = New-Object System.Windows.Thickness(1)
    $emptyCard.CornerRadius = New-Object System.Windows.CornerRadius(10)
    $emptyCard.Padding = New-Object System.Windows.Thickness(14, 20, 14, 20)

    $tb = New-Object System.Windows.Controls.TextBlock
    $tb.Text = "还没有添加监控对话。`n`n点击上方绿色「＋ 添加需要长期监控的对话」按钮，从你的 Antigravity 对话列表里选中即可开始监控。"
    $tb.Foreground = New-Brush "#94A3B8"
    $tb.FontFamily = New-Object System.Windows.Media.FontFamily("Microsoft YaHei UI")
    $tb.FontSize = 12
    $tb.TextWrapping = [System.Windows.TextWrapping]::Wrap
    $emptyCard.Child = $tb
    $taskListPanel.Children.Add($emptyCard) | Out-Null
    return
  }

  foreach ($t in $tasks) {
    $cid = [string]$t.conversationId
    $card = New-Object System.Windows.Controls.Border
    $card.Background = New-Brush "#121C30"
    $card.BorderBrush = if ($t.status -eq "waiting_quota") { New-Brush "#D97706" } elseif ($t.status -eq "armed") { New-Brush "#1D4ED8" } else { New-Brush "#263248" }
    $card.BorderThickness = New-Object System.Windows.Thickness(1)
    $card.CornerRadius = New-Object System.Windows.CornerRadius(10)
    $card.Padding = New-Object System.Windows.Thickness(11, 9, 11, 6)
    $card.Margin = New-Object System.Windows.Thickness(0, 0, 0, 8)

    $sp = New-Object System.Windows.Controls.StackPanel

    $head = New-Object System.Windows.Controls.DockPanel
    $badgeBg = "#334155"; $badgeFg = "#CBD5E1"; $badgeText = "已暂停"
    switch ($t.status) {
      "armed"         { $badgeBg = "#064E3B"; $badgeFg = "#34D399"; $badgeText = "长期监控中" }
      "waiting_quota" { $badgeBg = "#78350F"; $badgeFg = "#FCD34D"; $badgeText = "等双窗口恢复" }
      "completed"     { $badgeBg = "#1E293B"; $badgeFg = "#94A3B8"; $badgeText = "已完成" }
      "failed"        { $badgeBg = "#7F1D1D"; $badgeFg = "#FCA5A5"; $badgeText = "异常" }
    }
    $badge = New-Object System.Windows.Controls.Border
    $badge.Background = New-Brush $badgeBg
    $badge.CornerRadius = New-Object System.Windows.CornerRadius(9)
    $badge.Padding = New-Object System.Windows.Thickness(8, 2, 8, 2)
    $badge.VerticalAlignment = [System.Windows.VerticalAlignment]::Top
    [System.Windows.Controls.DockPanel]::SetDock($badge, [System.Windows.Controls.Dock]::Right)
    $badgeTb = New-Object System.Windows.Controls.TextBlock
    $badgeTb.Text = $badgeText
    $badgeTb.Foreground = New-Brush $badgeFg
    $badgeTb.FontSize = 10.5
    $badgeTb.FontWeight = [System.Windows.FontWeights]::SemiBold
    $badge.Child = $badgeTb

    $titleTb = New-Object System.Windows.Controls.TextBlock
    $titleTb.Text = if ($t.title) { [string]$t.title } else { $cid }
    $titleTb.Foreground = New-Brush "#FFFFFF"
    $titleTb.FontFamily = New-Object System.Windows.Media.FontFamily("Microsoft YaHei UI")
    $titleTb.FontSize = 12.5
    $titleTb.FontWeight = [System.Windows.FontWeights]::Bold
    $titleTb.TextWrapping = [System.Windows.TextWrapping]::Wrap
    $titleTb.Margin = New-Object System.Windows.Thickness(0, 0, 8, 0)

    $head.Children.Add($badge) | Out-Null
    $head.Children.Add($titleTb) | Out-Null
    $sp.Children.Add($head) | Out-Null

    $runLabel = if ($t.lastObservedRunState -eq "RUN_STATE_RUNNING") { "运行中" } else { "空闲" }
    $metaTb = New-Object System.Windows.Controls.TextBlock
    $metaTb.Text = "$runLabel · 条件: 5h≥$($t.min5hPct)% 且 周≥$($t.minWeeklyPct)% · 已续跑 $($t.resumeCount)/$($t.maxResumes)次"
    $metaTb.Foreground = New-Brush "#94A3B8"
    $metaTb.FontSize = 10.5
    $metaTb.Margin = New-Object System.Windows.Thickness(0, 4, 0, 0)
    $sp.Children.Add($metaTb) | Out-Null

    if ($t.blockedReason) {
      $warnBox = New-Object System.Windows.Controls.Border
      $warnBox.Background = New-Brush "#2A1E0A"
      $warnBox.BorderBrush = New-Brush "#78350F"
      $warnBox.BorderThickness = New-Object System.Windows.Thickness(1)
      $warnBox.CornerRadius = New-Object System.Windows.CornerRadius(6)
      $warnBox.Padding = New-Object System.Windows.Thickness(7, 4, 7, 4)
      $warnBox.Margin = New-Object System.Windows.Thickness(0, 5, 0, 0)
      $warnTb = New-Object System.Windows.Controls.TextBlock
      $resetTxt = if ($t.expectedResetAt) { " · 预计 $(Format-LocalTime $t.expectedResetAt) 恢复" } else { "" }
      $warnTb.Text = "⏳ $($t.blockedReason)$resetTxt"
      $warnTb.Foreground = New-Brush "#FDE68A"
      $warnTb.FontSize = 10.5
      $warnTb.TextWrapping = [System.Windows.TextWrapping]::Wrap
      $warnBox.Child = $warnTb
      $sp.Children.Add($warnBox) | Out-Null
    } elseif ($t.lastError) {
      $errTb = New-Object System.Windows.Controls.TextBlock
      $errTb.Text = "❌ $($t.lastError)"
      $errTb.Foreground = New-Brush "#FCA5A5"
      $errTb.FontSize = 10.5
      $errTb.TextWrapping = [System.Windows.TextWrapping]::Wrap
      $errTb.Margin = New-Object System.Windows.Thickness(0, 4, 0, 0)
      $sp.Children.Add($errTb) | Out-Null
    }

    $actRow = New-Object System.Windows.Controls.WrapPanel
    $actRow.Margin = New-Object System.Windows.Thickness(0, 8, 0, 0)

    $bNow = New-SmallActionBtn "立即续跑" "#0C4A6E" "#0284C7" "#E0F2FE"
    $bNow.Tag = $cid
    $bNow.Add_Click({
      param($s, $e)
      $res = Invoke-BridgeApi "POST" "/ball/action" @{ conversationId = [string]$s.Tag; action = "resume-now"; bypassQuotaCheck = $false }
      if ($res -and $res.ok) { Set-Footer "已唤醒该对话继续执行（方式=$($res.method)）" "#34D399" }
      else { Set-Footer "未唤醒：$($res.reason)$($res.error)" "#FCD34D" }
      Refresh-All
    })
    $actRow.Children.Add($bNow) | Out-Null

    if ($t.status -ne "waiting_quota") {
      $bWait = New-SmallActionBtn "等恢复" "#451A03" "#B45309" "#FDE68A"
      $bWait.Tag = $cid
      $bWait.Add_Click({
        param($s, $e)
        Invoke-BridgeApi "POST" "/ball/action" @{ conversationId = [string]$s.Tag; action = "wait" } | Out-Null
        Set-Footer "已切入等待双窗口额度恢复队列" "#FCD34D"
        Refresh-All
      })
      $actRow.Children.Add($bWait) | Out-Null
    }

    $bEdit = New-SmallActionBtn "编辑" "#1E293B" "#334155" "#CBD5E1"
    $bEdit.Tag = $t
    $bEdit.Add_Click({ param($s, $e) Open-EditTask $s.Tag })
    $actRow.Children.Add($bEdit) | Out-Null

    if ($t.status -eq "paused" -or $t.status -eq "completed" -or $t.status -eq "failed") {
      $bArm = New-SmallActionBtn "恢复监控" "#064E3B" "#059669" "#A7F3D0"
      $bArm.Tag = $cid
      $bArm.Add_Click({
        param($s, $e)
        Invoke-BridgeApi "POST" "/ball/action" @{ conversationId = [string]$s.Tag; action = "arm" } | Out-Null
        Set-Footer "已恢复长期监控" "#34D399"
        Refresh-All
      })
      $actRow.Children.Add($bArm) | Out-Null
    } else {
      $bPause = New-SmallActionBtn "暂停" "#1E293B" "#334155" "#CBD5E1"
      $bPause.Tag = $cid
      $bPause.Add_Click({
        param($s, $e)
        Invoke-BridgeApi "POST" "/ball/action" @{ conversationId = [string]$s.Tag; action = "pause" } | Out-Null
        Set-Footer "已暂停监控" "#94A3B8"
        Refresh-All
      })
      $actRow.Children.Add($bPause) | Out-Null
    }

    $bDel = New-SmallActionBtn "移除" "#450A0A" "#991B1B" "#FCA5A5"
    $bDel.Tag = $cid
    $bDel.Add_Click({
      param($s, $e)
      Invoke-BridgeApi "POST" "/ball/action" @{ conversationId = [string]$s.Tag; action = "remove" } | Out-Null
      Set-Footer "已从监控列表移除" "#94A3B8"
      Refresh-All
    })
    $actRow.Children.Add($bDel) | Out-Null

    $sp.Children.Add($actRow) | Out-Null
    $card.Child = $sp
    $taskListPanel.Children.Add($card) | Out-Null
  }
}

function Populate-GroupCombo([string]$preferVal = "") {
  $curSel = if ($preferVal) { $preferVal } elseif ($addGroupCombo.SelectedItem) { [string]$addGroupCombo.SelectedItem.Tag } else { "auto" }
  $addGroupCombo.Items.Clear()
  $opts = @(@{ Label = "自动识别（推荐）"; Value = "auto" })
  foreach ($g in @($script:State.quota.groups)) {
    $opts += @{ Label = [string]$g.displayName; Value = [string]$g.displayName }
  }
  $opts += @{ Label = "全部模型池同时达标"; Value = "all" }
  $selIdx = 0
  for ($i = 0; $i -lt $opts.Count; $i++) {
    $item = New-Object System.Windows.Controls.ComboBoxItem
    $item.Content = $opts[$i].Label
    $item.Tag = $opts[$i].Value
    $addGroupCombo.Items.Add($item) | Out-Null
    if ($opts[$i].Value -eq $curSel) { $selIdx = $i }
  }
  $addGroupCombo.SelectedIndex = $selIdx
}

function Test-AnyQuotaExhausted {
  $s = $script:State.settings
  $p5 = if ($s) { [double]$s.defaultPause5hPct } else { 2.0 }
  $pw = if ($s) { [double]$s.defaultPauseWeeklyPct } else { 1.0 }
  foreach ($g in @($script:State.quota.groups)) {
    if ($g.bucket5h.present -and [double]$g.bucket5h.remainingPct -le $p5) { return $true }
    if ($g.bucketWeekly.present -and [double]$g.bucketWeekly.remainingPct -le $pw) { return $true }
  }
  return $false
}

function Render-ConvPicker {
  if ($script:EditMode) { return }
  $convPickerPanel.Children.Clear()
  Populate-GroupCombo

  $filter = [string]$searchConvBox.Text
  $convs = @($script:State.conversations)
  if ($filter.Trim()) {
    $kw = $filter.Trim()
    $convs = @($convs | Where-Object { ($_.title -like "*$kw*") -or ($_.id -like "*$kw*") })
  }

  if ($convs.Count -eq 0) {
    $tb = New-Object System.Windows.Controls.TextBlock
    $tb.Text = "没有找到匹配的对话，可点击右上角「刷新列表」。"
    $tb.Foreground = New-Brush "#94A3B8"
    $tb.FontSize = 12
    $tb.Margin = New-Object System.Windows.Thickness(4, 12, 4, 12)
    $convPickerPanel.Children.Add($tb) | Out-Null
    return
  }

  foreach ($c in $convs) {
    $cid = [string]$c.id
    $title = [string]$c.title
    $isSel = ($script:SelectedConvId -eq $cid)

    $row = New-Object System.Windows.Controls.Border
    $row.Background = if ($isSel) { New-Brush "#163556" } else { New-Brush "#121C30" }
    $row.BorderBrush = if ($isSel) { New-Brush "#38BDF8" } else { New-Brush "#23314A" }
    $row.BorderThickness = New-Object System.Windows.Thickness($(if ($isSel) { 1.6 } else { 1 }))
    $row.CornerRadius = New-Object System.Windows.CornerRadius(8)
    $row.Padding = New-Object System.Windows.Thickness(10, 7, 10, 7)
    $row.Margin = New-Object System.Windows.Thickness(0, 0, 0, 6)
    $row.Cursor = [System.Windows.Input.Cursors]::Hand
    $row.Tag = @{ Id = $cid; Title = $title; RunState = [string]$c.runState }

    $sp = New-Object System.Windows.Controls.StackPanel
    $top = New-Object System.Windows.Controls.DockPanel

    $rightTag = New-Object System.Windows.Controls.TextBlock
    $rightTag.FontSize = 10.5
    $rightTag.FontWeight = [System.Windows.FontWeights]::SemiBold
    if ($isSel) {
      $rightTag.Text = "✓ 已选中"
      $rightTag.Foreground = New-Brush "#38BDF8"
    } elseif ($c.managedStatus) {
      $rightTag.Text = "已在监控"
      $rightTag.Foreground = New-Brush "#34D399"
    } elseif ($c.runState -eq "RUN_STATE_RUNNING") {
      $rightTag.Text = "● 运行中"
      $rightTag.Foreground = New-Brush "#60A5FA"
    } else {
      $rightTag.Text = "空闲"
      $rightTag.Foreground = New-Brush "#64748B"
    }
    [System.Windows.Controls.DockPanel]::SetDock($rightTag, [System.Windows.Controls.Dock]::Right)

    $tTb = New-Object System.Windows.Controls.TextBlock
    $tTb.Text = $title
    $tTb.Foreground = New-Brush "#F8FAFC"
    $tTb.FontFamily = New-Object System.Windows.Media.FontFamily("Microsoft YaHei UI")
    $tTb.FontSize = 12
    $tTb.FontWeight = [System.Windows.FontWeights]::SemiBold
    $tTb.TextTrimming = [System.Windows.TextTrimming]::CharacterEllipsis
    $tTb.Margin = New-Object System.Windows.Thickness(0, 0, 8, 0)

    $top.Children.Add($rightTag) | Out-Null
    $top.Children.Add($tTb) | Out-Null
    $sp.Children.Add($top) | Out-Null

    $subTb = New-Object System.Windows.Controls.TextBlock
    $subTb.Text = "更新于 $(Format-LocalTime $c.updateTime)"
    $subTb.Foreground = New-Brush "#64748B"
    $subTb.FontSize = 10
    $subTb.Margin = New-Object System.Windows.Thickness(0, 2, 0, 0)
    $sp.Children.Add($subTb) | Out-Null

    $row.Child = $sp
    $row.Add_MouseLeftButtonUp({
      param($s, $e)
      $info = $s.Tag
      $script:SelectedConvId = $info.Id
      $script:SelectedConvTitle = $info.Title
      if ($info.RunState -eq "RUN_STATE_IDLE" -and (Test-AnyQuotaExhausted)) {
        $addWaitNowCheck.IsChecked = $true
        Set-Footer "已选中「$($info.Title)」· 检测到配额见底，已自动勾选等恢复唤醒" "#FCD34D"
      } else {
        Set-Footer "已选中「$($info.Title)」，点击下方确认添加即可" "#7DD3FC"
      }
      Render-ConvPicker
    })
    $convPickerPanel.Children.Add($row) | Out-Null
  }
}

function Render-SettingsAndLogs {
  $s = $script:State.settings
  if ($s) {
    $setMin5hBox.Text = [string]$s.defaultMin5hPct
    $setMinWBox.Text  = [string]$s.defaultMinWeeklyPct
    $setPollBox.Text  = [string]$s.pollIntervalSec
    $setAutoLaunchChk.IsChecked = ($s.floatingBallEnabled -ne $false)
  }
  $logsPanel.Children.Clear()
  $hist = @($script:State.history)
  if ($hist.Count -eq 0) {
    $tb = New-Object System.Windows.Controls.TextBlock
    $tb.Text = "暂无运行日志。"
    $tb.Foreground = New-Brush "#64748B"
    $tb.FontSize = 11.5
    $logsPanel.Children.Add($tb) | Out-Null
    return
  }
  foreach ($h in ($hist | Select-Object -First 25)) {
    $row = New-Object System.Windows.Controls.Border
    $row.Background = New-Brush "#121C30"
    $row.CornerRadius = New-Object System.Windows.CornerRadius(7)
    $row.Padding = New-Object System.Windows.Thickness(8, 5, 8, 5)
    $row.Margin = New-Object System.Windows.Thickness(0, 0, 0, 5)
    $sp = New-Object System.Windows.Controls.StackPanel
    $top = New-Object System.Windows.Controls.DockPanel
    $tm = New-Object System.Windows.Controls.TextBlock
    $tm.Text = Format-LocalTime $h.time
    $tm.Foreground = New-Brush "#64748B"
    $tm.FontSize = 10
    [System.Windows.Controls.DockPanel]::SetDock($tm, [System.Windows.Controls.Dock]::Right)
    $ev = New-Object System.Windows.Controls.TextBlock
    $ev.Text = [string]$h.event
    $ev.Foreground = New-Brush "#38BDF8"
    $ev.FontSize = 10.5
    $ev.FontWeight = [System.Windows.FontWeights]::SemiBold
    $top.Children.Add($tm) | Out-Null
    $top.Children.Add($ev) | Out-Null
    $sp.Children.Add($top) | Out-Null
    $dt = New-Object System.Windows.Controls.TextBlock
    $dt.Text = [string]$h.detail
    $dt.Foreground = New-Brush "#E2E8F0"
    $dt.FontSize = 11
    $dt.TextWrapping = [System.Windows.TextWrapping]::Wrap
    $dt.Margin = New-Object System.Windows.Thickness(0, 2, 0, 0)
    $sp.Children.Add($dt) | Out-Null
    $row.Child = $sp
    $logsPanel.Children.Add($row) | Out-Null
  }
}

function Refresh-All {
  $res = Invoke-BridgeApi "GET" "/ball/state"
  if ($res -and $res.ok) {
    $script:State = $res
    Update-OrbVisual
    if ($panelWin.IsVisible) {
      Render-QuotaSection
      Render-TaskList
      if ($script:CurrentView -eq "add" -and -not $script:EditMode) {
        Render-ConvPicker
      }
    }
  } else {
    Update-OrbVisual
    if ($script:FailCount -ge 6) {
      $panelWin.Close()
      $orbWin.Close()
    }
  }
}

# ============================================================================
# 3. Drag vs Click Interaction on Floating Orb
# ============================================================================
$script:IsDown = $false
$script:Dragged = $false
$script:StartScreenPt = $null
$script:StartWinLeft = 0.0
$script:StartWinTop = 0.0

$orbRoot.Add_MouseLeftButtonDown({
  param($s, $e)
  $script:IsDown = $true
  $script:Dragged = $false
  $script:StartScreenPt = $orbWin.PointToScreen($e.GetPosition($orbWin))
  $script:StartWinLeft = $orbWin.Left
  $script:StartWinTop = $orbWin.Top
  $orbRoot.CaptureMouse() | Out-Null
})

$orbRoot.Add_MouseMove({
  param($s, $e)
  if (-not $script:IsDown) { return }
  $curPt = $orbWin.PointToScreen($e.GetPosition($orbWin))
  $dx = $curPt.X - $script:StartScreenPt.X
  $dy = $curPt.Y - $script:StartScreenPt.Y
  if ([Math]::Abs($dx) -gt 4 -or [Math]::Abs($dy) -gt 4) { $script:Dragged = $true }
  if ($script:Dragged) {
    $orbWin.Left = $script:StartWinLeft + $dx
    $orbWin.Top  = $script:StartWinTop + $dy
    if ($panelWin.IsVisible) { Position-PanelNearOrb }
  }
})

$orbRoot.Add_MouseLeftButtonUp({
  param($s, $e)
  if (-not $script:IsDown) { return }
  $script:IsDown = $false
  $orbRoot.ReleaseMouseCapture()
  if ($script:Dragged) {
    Save-BallPosition $orbWin.Left $orbWin.Top
  } else {
    if ($panelWin.IsVisible) {
      $panelWin.Hide()
    } else {
      Switch-View "home"
      Position-PanelNearOrb
      $panelWin.Show()
      $panelWin.Activate()
      Refresh-All
    }
  }
})

# Right-click context menu on orb
$ctx = New-Object System.Windows.Controls.ContextMenu
$miOpen = New-Object System.Windows.Controls.MenuItem; $miOpen.Header = "打开 / 收起管理面板"
$miOpen.Add_Click({
  if ($panelWin.IsVisible) { $panelWin.Hide() } else { Switch-View "home"; Position-PanelNearOrb; $panelWin.Show(); $panelWin.Activate(); Refresh-All }
})
$miAdd = New-Object System.Windows.Controls.MenuItem; $miAdd.Header = "＋ 添加需要监控的对话"
$miAdd.Add_Click({
  Position-PanelNearOrb
  $panelWin.Show()
  $panelWin.Activate()
  Open-AddPicker
})
$miPoll = New-Object System.Windows.Controls.MenuItem; $miPoll.Header = "立即刷新双窗口配额"
$miPoll.Add_Click({
  Invoke-BridgeApi "POST" "/ball/poll" @{} | Out-Null
  Refresh-All
})
$miTop = New-Object System.Windows.Controls.MenuItem; $miTop.Header = "窗口置顶：已开启"
$miTop.Add_Click({
  $script:IsTopmost = -not $script:IsTopmost
  $orbWin.Topmost = $script:IsTopmost
  $panelWin.Topmost = $script:IsTopmost
  $miTop.Header = if ($script:IsTopmost) { "窗口置顶：已开启" } else { "窗口置顶：已关闭" }
})
$miExit = New-Object System.Windows.Controls.MenuItem; $miExit.Header = "隐藏 / 关闭悬浮球"
$miExit.Add_Click({
  $panelWin.Close()
  $orbWin.Close()
})
$ctx.Items.Add($miOpen) | Out-Null
$ctx.Items.Add($miAdd)  | Out-Null
$ctx.Items.Add($miPoll) | Out-Null
$ctx.Items.Add($miTop)  | Out-Null
$ctx.Items.Add((New-Object System.Windows.Controls.Separator)) | Out-Null
$ctx.Items.Add($miExit) | Out-Null
$orbRoot.ContextMenu = $ctx

# ============================================================================
# 4. Panel Window Events
# ============================================================================
$headerDrag.Add_MouseLeftButtonDown({
  param($s, $e)
  if ($e.LeftButton -eq [System.Windows.Input.MouseButtonState]::Pressed) {
    try { $panelWin.DragMove() } catch {}
  }
})

$btnClosePanel.Add_Click({ $panelWin.Hide() })
$btnRefresh.Add_Click({
  Invoke-BridgeApi "POST" "/ball/poll" @{} | Out-Null
  Refresh-All
  Set-Footer "已刷新实时双窗口配额与对话列表" "#7DD3FC"
})
$btnSettingsTab.Add_Click({
  if ($script:CurrentView -eq "settings") { Switch-View "home" } else { Refresh-All; Switch-View "settings" }
})
$btnSettingsBack.Add_Click({ Switch-View "home" })
$btnOpenAdd.Add_Click({ Open-AddPicker })
$btnBackHome.Add_Click({ Switch-View "home" })
$btnRefreshConvs.Add_Click({
  Refresh-All
  Render-ConvPicker
  Set-Footer "已刷新最近普通交互对话列表" "#7DD3FC"
})
$searchConvBox.Add_TextChanged({
  $searchPlaceholder.Visibility = if ([string]::IsNullOrEmpty($searchConvBox.Text)) { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }
  Render-ConvPicker
})

$btnConfirmAdd.Add_Click({
  if (-not $script:SelectedConvId) {
    Set-Footer "请先在上方列表中点选一个需要监控的对话！" "#FCA5A5"
    return
  }
  $grp = if ($addGroupCombo.SelectedItem) { [string]$addGroupCombo.SelectedItem.Tag } else { "auto" }
  $m5 = 20; [void][double]::TryParse($addMin5hBox.Text, [ref]$m5)
  $mw = 5;  [void][double]::TryParse($addMinWeeklyBox.Text, [ref]$mw)
  $res = Invoke-BridgeApi "POST" "/ball/add" @{
    conversationId = $script:SelectedConvId
    title          = $script:SelectedConvTitle
    modelGroup     = $grp
    min5hPct       = $m5
    minWeeklyPct   = $mw
    startWaiting   = [bool]$addWaitNowCheck.IsChecked
    resumePrompt   = [string]$addPromptBox.Text
  }
  if ($res -and $res.ok) {
    $verb = if ($script:EditMode) { "已更新监控规则" } else { "已添加到长期监控" }
    Set-Footer "${verb}：「$($script:SelectedConvTitle)」" "#34D399"
    Switch-View "home"
    Refresh-All
  } else {
    Set-Footer "保存失败：$($res.error)" "#FCA5A5"
  }
})

$btnSaveSettings.Add_Click({
  $m5 = 20; [void][double]::TryParse($setMin5hBox.Text, [ref]$m5)
  $mw = 5;  [void][double]::TryParse($setMinWBox.Text, [ref]$mw)
  $pl = 30; [void][int]::TryParse($setPollBox.Text, [ref]$pl)
  $res = Invoke-BridgeApi "POST" "/ball/settings" @{
    defaultMin5hPct     = $m5
    defaultMinWeeklyPct = $mw
    pollIntervalSec     = $pl
    floatingBallEnabled = [bool]$setAutoLaunchChk.IsChecked
  }
  if ($res -and $res.ok) {
    Set-Footer "默认双窗口策略已保存" "#34D399"
    Refresh-All
  } else {
    Set-Footer "保存失败：$($res.error)" "#FCA5A5"
  }
})

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromSeconds(6)
$timer.Add_Tick({ Refresh-All })
$timer.Start()

$orbWin.Add_Closed({
  try { $timer.Stop() } catch {}
  try { $panelWin.Close() } catch {}
  try { $mutex.ReleaseMutex() } catch {}
  try { $mutex.Dispose() } catch {}
})

Load-BridgeInfo | Out-Null
Refresh-All
$orbWin.ShowDialog() | Out-Null
