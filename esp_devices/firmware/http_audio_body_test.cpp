#include <string>
#include <cassert>
#include <cstring>
#include "potatokid_esp/http_audio_body.h"
struct Input {
 std::string bytes; size_t pos=0, released=0;
 size_t available(){ return released-pos; }
 int read(){ return available()? (unsigned char)bytes[pos++] : -1; }
 size_t readBytes(uint8_t* out,size_t n){ if(n>available())n=available(); memcpy(out,bytes.data()+pos,n);pos+=n;return n; }
};
std::string decode(std::string s,bool chunked,bool bad=false){
 Input in; in.bytes=s; HttpAudioBody<Input> body(&in,chunked); std::string out;
 for(size_t tick=0;tick<s.size()+30;tick++){
  if(in.released<s.size())in.released++;
  for(int i=0;i<4;i++){ uint8_t b[3];size_t n=body.readBytes(b,3);out.append((char*)b,n); }
 }
 assert(body.failed()==bad);
 if(chunked&&!bad)assert(body.ended());
 return out;
}
int main(){
 assert(decode("3\r\nID3\r\n4;foo=bar\r\nABCD\r\n0\r\nX: y\r\n\r\n",true)=="ID3ABCD");
 assert(decode("4\r\nRIFF\r\n4\r\nWAVE\r\n0\r\n\r\n",true)=="RIFFWAVE");
 assert(decode("ID3plain",false)=="ID3plain");
 assert(decode("RIFFplain",false)=="RIFFplain");
 decode("Z\r\n",true,true);decode("100000000\r\n",true,true);decode("1\r\naXX",true,true);
 assert(decode("0\r\n\r\n",true).empty());
}
