import { Layout, Typography } from 'antd';
import ImageUploader from './components/ImageUploader';

const { Header, Content } = Layout;

export default function App() {
  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Content style={{ padding: 24 }}>
        <ImageUploader />
      </Content>
    </Layout>
  );
}
