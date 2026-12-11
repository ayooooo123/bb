Pod::Spec.new do |s|
  s.name = 'BbHolepunchP2p'
  s.version = '0.0.1'
  s.summary = 'Holepunch HyperDHT P2P loopback tunnel bridge for bb Mobile'
  s.description = s.summary
  s.license = { :type => 'MIT' }
  s.author = 'bb'
  s.homepage = 'https://github.com/ayooooo123/bb'
  s.source = { :git => 'https://github.com/ayooooo123/bb.git' }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.swift'
end
