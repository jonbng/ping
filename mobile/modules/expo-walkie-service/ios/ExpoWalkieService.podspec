Pod::Spec.new do |s|
  s.name = 'ExpoWalkieService'
  s.version = '1.0.0'
  s.summary = 'Ping native audio and relay transport for the shared Skia app'
  s.description = s.summary
  s.license = { :type => 'MIT' }
  s.author = 'Ping'
  s.homepage = 'https://ping-relay.jonathanb.dk'
  s.platform = :ios, '17.0'
  s.swift_version = '5.0'
  s.source = { :git => '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.swift'
end
