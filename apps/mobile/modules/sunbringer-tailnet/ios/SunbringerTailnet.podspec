Pod::Spec.new do |s|
  s.name = 'SunbringerTailnet'
  s.version = '1.0.0'
  s.summary = 'An in-process tailnet node for Sunbringer.'
  s.homepage = 'https://github.com/poppinzhang/Sunbringer'
  s.author = 'poppinzhang'
  s.license = 'Apache-2.0'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.source_files = '*.swift'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'Tailnet', 'Security', 'CoreFoundation'
  s.libraries = 'resolv'
  product = '${PODS_CONFIGURATION_BUILD_DIR}/SunbringerTailnetGo'
  paths = { 'FRAMEWORK_SEARCH_PATHS' => "$(inherited) \"#{product}\"" }
  s.pod_target_xcconfig = paths.merge('ENABLE_USER_SCRIPT_SANDBOXING' => 'NO')
  s.user_target_xcconfig = paths
  s.script_phase = {
    :name => 'Build embedded tailnet',
    :execution_position => :before_compile,
    :script => 'bash "$PODS_TARGET_SRCROOT/build.sh"',
    :always_out_of_date => '1',
    :output_files => %w[Tailnet Modules/module.modulemap Headers/Tailnet.h Headers/Tailnet.objc.h Headers/Universe.objc.h Headers/ref.h].map { |file| "#{product}/Tailnet.framework/#{file}" }
  }
end
